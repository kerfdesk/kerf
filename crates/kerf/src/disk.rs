// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Writes to a disk that may be full. The journal and the market recording write through [`put`], so a test can take
//! the room away in the middle of a line, as a full disk does.

use std::fs::File;
use std::io::{Error, ErrorKind, Result, Write};
use std::path::Path;

/// Is it the room that is missing, and not the folder or the right to write there?
pub(crate) fn is_full(error: &Error) -> bool {
    matches!(
        error.kind(),
        ErrorKind::StorageFull | ErrorKind::QuotaExceeded
    )
}

/// Moves `from` over `to`; a test can have it refused, as Windows does while another program holds one of them.
pub(crate) fn rename(from: &Path, to: &Path) -> Result<()> {
    #[cfg(test)]
    if refused(from).0 {
        return Err(Error::from(ErrorKind::PermissionDenied));
    }
    std::fs::rename(from, to)
}

/// All of a file; a test can have it refused, as when another program holds it.
pub(crate) fn read(path: &Path) -> Result<Vec<u8>> {
    #[cfg(test)]
    if held().contains(path) {
        return Err(Error::from(ErrorKind::PermissionDenied));
    }
    std::fs::read(path)
}

/// Empties `file`, which stands at `_path`; a test can have it refused, as Windows does for a file another program has mapped.
pub(crate) fn empty(file: &File, _path: &Path) -> Result<()> {
    #[cfg(test)]
    if refused(_path).1 {
        return Err(Error::from(ErrorKind::PermissionDenied));
    }
    file.set_len(0)
}

/// Writes `bytes` to the end of `file`, which stands at `path`.
#[cfg(not(test))]
pub(crate) fn put(file: &mut File, _path: &Path, bytes: &[u8]) -> Result<()> {
    file.write_all(bytes)
}

#[cfg(test)]
pub(crate) fn put(file: &mut File, path: &Path, bytes: &[u8]) -> Result<()> {
    let slow = path.parent().and_then(|dir| slow().get(dir).copied());
    if let Some(each) = slow {
        std::thread::sleep(each);
    }
    let mut rooms = rooms();
    let Some(left) = path.parent().and_then(|dir| rooms.get_mut(dir)) else {
        return file.write_all(bytes);
    };
    let fits = bytes.len().min(*left);
    *left -= fits;
    file.write_all(&bytes[..fits])?;
    if fits < bytes.len() {
        return Err(Error::from(ErrorKind::StorageFull));
    }
    Ok(())
}

/// What a folder still takes, for the tests: a folder that is not named here takes everything.
#[cfg(test)]
fn rooms() -> std::sync::MutexGuard<'static, std::collections::HashMap<std::path::PathBuf, usize>> {
    static LEFT: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<std::path::PathBuf, usize>>,
    > = std::sync::OnceLock::new();
    LEFT.get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

/// `Some(n)`: the disk under `dir` takes `n` more bytes and is full then. `None`: there is room again.
#[cfg(test)]
pub(crate) fn leave_room(dir: &Path, bytes: Option<usize>) {
    match bytes {
        Some(bytes) => rooms().insert(dir.to_path_buf(), bytes),
        None => rooms().remove(dir),
    };
}

/// How long a write into a folder takes, for the tests: a folder that is not named here takes no time of its own.
#[cfg(test)]
fn slow() -> std::sync::MutexGuard<
    'static,
    std::collections::HashMap<std::path::PathBuf, std::time::Duration>,
> {
    static EACH: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<std::path::PathBuf, std::time::Duration>>,
    > = std::sync::OnceLock::new();
    EACH.get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

/// `Some(each)`: every write into `dir` takes that long. `None`: it is quick again.
#[cfg(test)]
pub(crate) fn slow_down(dir: &Path, each: Option<std::time::Duration>) {
    match each {
        Some(each) => slow().insert(dir.to_path_buf(), each),
        None => slow().remove(dir),
    };
}

#[cfg(test)]
type Refused = std::collections::HashMap<std::path::PathBuf, (bool, bool)>;

/// Whether the folder of `path` refuses a rename, and whether it refuses to empty a file.
#[cfg(test)]
fn refused(path: &Path) -> (bool, bool) {
    let all = refusals();
    path.parent()
        .and_then(|dir| all.get(dir).copied())
        .unwrap_or_default()
}

#[cfg(test)]
fn refusals() -> std::sync::MutexGuard<'static, Refused> {
    static ALL: std::sync::OnceLock<std::sync::Mutex<Refused>> = std::sync::OnceLock::new();
    ALL.get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

/// What is refused in `dir` from here on: to rename a full file, to empty one.
#[cfg(test)]
pub(crate) fn refuse(dir: &Path, rename: bool, empty: bool) {
    refusals().insert(dir.to_path_buf(), (rename, empty));
}

#[cfg(test)]
fn held() -> std::sync::MutexGuard<'static, std::collections::HashSet<std::path::PathBuf>> {
    static ALL: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashSet<std::path::PathBuf>>,
    > = std::sync::OnceLock::new();
    ALL.get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

/// Whether the file at `path` can be read from here on.
#[cfg(test)]
pub(crate) fn hold(path: &Path, hold: bool) {
    if hold {
        held().insert(path.to_path_buf());
    } else {
        held().remove(path);
    }
}
