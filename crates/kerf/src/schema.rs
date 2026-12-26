// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Versions of the files KERF keeps next to its config. Each says which version of its format it
//! holds (`schema_version`). A start reads an older version and moves it on; it never guesses at
//! a newer one. Such a file, like one that does not parse, is set aside next to itself
//! (`<name>.bad…`) or left untouched, and the desk starts without it and says so: a file nobody
//! can read must neither stop the desk nor act.
//!
//! | file                          | version | older versions                      |
//! |-------------------------------|---------|-------------------------------------|
//! | kerf.toml                     | 1       | 0: no `schema_version` key           |
//! | kerf-standing-….json          | 1       | 0: the sections without a wrapper    |
//! | kerf-journal-….jsonl          | 1       | 0: no `{"k":"schema"}` first line    |
//! | kerf-keys.vault               | 1       | none                                 |
//! | kerf-layouts.json             | 1       | none                                 |
//! | kerf-prefs.json               | 1       | none                                 |
//! | kerf-tilt.json                | 1       | none                                 |
//! | kerf-fee-tier.json            | 1       | none                                 |
//! | kerf-proposals.json           | 1       | none                                 |
//! | kerf-proposals-log.json       | 1       | none                                 |
//! | kerf-proposals-pending-….json | 1       | none                                 |
//! | kerf-bots-orders-….jsonl      | 1       | none                                 |
//!
//! Other files of the desk take the common form `{ "schema_version": n, "data": … }` through
//! [`read_json`] and [`write_json`], which move an older version on step by step.

use std::path::{Path, PathBuf};

pub const CONFIG: u32 = 1;
pub const STANDING: u32 = 1;
pub const JOURNAL: u32 = 1;

/// What a file's version says about it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Version {
    Current,
    /// written by an older version: read, and written back in the current format
    Older(u32),
    /// written by a newer version: not interpreted
    Newer(u32),
}

pub fn compare(found: u32, current: u32) -> Version {
    match found.cmp(&current) {
        std::cmp::Ordering::Equal => Version::Current,
        std::cmp::Ordering::Less => Version::Older(found),
        std::cmp::Ordering::Greater => Version::Newer(found),
    }
}

/// Moves a file to `<name>.bad`, replacing an older one there, so the content can still be
/// looked at and the next write starts clean. `None`: it could not be moved.
pub fn set_aside(path: &Path) -> Option<PathBuf> {
    let mut name = path.as_os_str().to_os_string();
    name.push(".bad");
    let aside = PathBuf::from(name);
    std::fs::rename(path, &aside).ok().map(|()| aside)
}

/// Moves a file to `<name>.bad-<ms>`, never over an earlier one: for kerf.toml, whose content a
/// person wrote and may want back.
pub fn set_aside_dated(path: &Path, now_ms: u64) -> Option<PathBuf> {
    let mut name = path.as_os_str().to_os_string();
    name.push(format!(".bad-{now_ms}"));
    let aside = PathBuf::from(name);
    if aside.exists() {
        return None;
    }
    std::fs::rename(path, &aside).ok().map(|()| aside)
}

/// What reading a versioned JSON file gave.
#[derive(Debug, PartialEq)]
pub enum Loaded<T> {
    /// no file yet
    Missing,
    /// the content, moved on to the current version if it was older
    Read(T),
    /// the file could not be used and was set aside (or left where it is): why, for the person
    SetAside(String),
}

/// One step of a migration: version `from`'s `data` as version `from + 1`'s.
pub type Step = fn(from: u32, data: serde_json::Value) -> Result<serde_json::Value, String>;

/// Reads a file in the common form `{ "schema_version": n, "data": … }` (the layout presets, the
/// drawings of a chart, the webhook settings). An older version is moved on one `step` at a time;
/// a file that does not parse, does not fit `T`, or comes from a newer version is set aside as
/// `<name>.bad` and `SetAside` says so. It never fails otherwise.
pub fn read_json<T: serde::de::DeserializeOwned>(
    path: &Path,
    current: u32,
    step: Step,
) -> Loaded<T> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Loaded::Missing,
        Err(error) => {
            return Loaded::SetAside(format!(
                "cannot read {}: {error}; it was left where it is",
                path.display()
            ))
        }
    };
    let parsed = serde_json::from_slice::<serde_json::Value>(&bytes)
        .map_err(|error| format!("is damaged ({error})"))
        .and_then(|file| {
            let version = file["schema_version"]
                .as_u64()
                .and_then(|v| u32::try_from(v).ok())
                .ok_or("has no schema_version")?;
            let mut data = file.get("data").cloned().ok_or("has no data")?;
            match compare(version, current) {
                Version::Newer(found) => {
                    return Err(format!(
                        "was written by a newer KERF (schema {found}; this version knows {current})"
                    ))
                }
                Version::Older(from) => {
                    for at in from..current {
                        data = step(at, data).map_err(|why| {
                            format!("could not be moved on from schema {at} ({why})")
                        })?;
                    }
                }
                Version::Current => {}
            }
            serde_json::from_value::<T>(data).map_err(|error| format!("does not fit ({error})"))
        });
    match parsed {
        Ok(value) => Loaded::Read(value),
        Err(why) => Loaded::SetAside(format!(
            "{} {why} and was {}",
            path.display(),
            match set_aside(path) {
                Some(to) => format!("moved to {}", to.display()),
                None => "left where it is".to_string(),
            }
        )),
    }
}

/// Writes `data` as `{ "schema_version": current, "data": … }`, atomically.
pub fn write_json<T: serde::Serialize>(path: &Path, current: u32, data: &T) -> std::io::Result<()> {
    let file = serde_json::json!({ "schema_version": current, "data": data });
    let bytes = serde_json::to_vec_pretty(&file).map_err(std::io::Error::other)?;
    crate::config::write_atomically(path, &bytes, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_compare() {
        assert_eq!(compare(1, 1), Version::Current);
        assert_eq!(compare(0, 1), Version::Older(0));
        assert_eq!(compare(7, 1), Version::Newer(7));
    }

    #[test]
    fn files_set_aside_keep_their_content() {
        let dir = std::env::temp_dir().join(format!(
            "kerf-schema-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("kerf-standing-testnet-paper.json");
        std::fs::write(&path, "first").unwrap();
        let aside = set_aside(&path).unwrap();
        assert!(!path.exists() && aside.ends_with("kerf-standing-testnet-paper.json.bad"));
        std::fs::write(&path, "second").unwrap();
        assert_eq!(set_aside(&path).unwrap(), aside);
        assert_eq!(std::fs::read_to_string(&aside).unwrap(), "second");
        let config = dir.join("kerf.toml");
        std::fs::write(&config, "mine").unwrap();
        let dated = set_aside_dated(&config, 42).unwrap();
        assert!(dated.ends_with("kerf.toml.bad-42"));
        std::fs::write(&config, "again").unwrap();
        assert!(
            set_aside_dated(&config, 42).is_none(),
            "an earlier one is never replaced"
        );
        assert_eq!(std::fs::read_to_string(&dated).unwrap(), "mine");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Version 1 kept a list of names, version 2 objects with a name, version 3 adds a colour.
    fn step(from: u32, data: serde_json::Value) -> Result<serde_json::Value, String> {
        match from {
            1 => Ok(serde_json::Value::Array(
                data.as_array()
                    .ok_or("not a list")?
                    .iter()
                    .map(|name| serde_json::json!({ "name": name }))
                    .collect(),
            )),
            2 => Ok(serde_json::Value::Array(
                data.as_array()
                    .ok_or("not a list")?
                    .iter()
                    .map(|item| {
                        let mut item = item.clone();
                        item["color"] = "lime".into();
                        item
                    })
                    .collect(),
            )),
            other => Err(format!("no step from {other}")),
        }
    }

    #[derive(Debug, PartialEq, serde::Deserialize, serde::Serialize)]
    struct Line {
        name: String,
        color: String,
    }

    #[test]
    fn versioned_json_moves_on_and_sets_aside() {
        let dir = std::env::temp_dir().join(format!(
            "kerf-schema-json-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("kerf-layouts.json");
        assert_eq!(read_json::<Vec<Line>>(&path, 3, step), Loaded::Missing);
        std::fs::write(&path, r#"{"schema_version": 1, "data": ["support"]}"#).unwrap();
        let moved_on = vec![Line {
            name: "support".into(),
            color: "lime".into(),
        }];
        assert_eq!(read_json(&path, 3, step), Loaded::Read(moved_on));
        write_json(
            &path,
            3,
            &vec![Line {
                name: "x".into(),
                color: "red".into(),
            }],
        )
        .unwrap();
        let written: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(written["schema_version"], 3);
        assert!(
            matches!(read_json::<Vec<Line>>(&path, 3, step), Loaded::Read(v) if v[0].name == "x")
        );
        for (content, why) in [
            (r#"{"schema_version": 4, "data": []}"#, "newer KERF"),
            (r#"{"schema_version": 3, "data": [1]}"#, "does not fit"),
            (r#"{"data": []}"#, "no schema_version"),
            ("{\"schema_version\": 3, \"da", "damaged"),
            (
                r#"{"schema_version": 0, "data": []}"#,
                "could not be moved on",
            ),
        ] {
            std::fs::write(&path, content).unwrap();
            match read_json::<Vec<Line>>(&path, 3, step) {
                Loaded::SetAside(note) => {
                    assert!(
                        note.contains(why) && note.contains(".bad"),
                        "{content}: {note}"
                    )
                }
                other => panic!("{content}: {other:?}"),
            }
            assert!(!path.exists());
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
