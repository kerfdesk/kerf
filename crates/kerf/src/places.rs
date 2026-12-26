// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Where the desk keeps its files: which `kerf.toml` is in use, and so the folder every other
//! writable file lives in (logs, journals, layouts, prefs, recordings, tokens, the key vault...
//! all of them sit next to the config).
//!
//! The working directory is never a candidate. A desk started from a shortcut whose "start in"
//! is `C:\WINDOWS\system32` (or from any read-only folder) used to look for `kerf.toml` there
//! and fail with "Access is denied" on the first save. The order is:
//!
//! 1. `--config <path>`, or the `KERF_CONFIG` variable;
//! 2. portable mode: a `kerf.toml` (or the older `hl-edge.toml`) that already exists next to the
//!    executable, but only when that folder is no system or program folder and a file can really
//!    be written there;
//! 3. the per-user folder: `%APPDATA%\kerf` on Windows, `~/Library/Application Support/kerf` on
//!    macOS, `$XDG_CONFIG_HOME/kerf` or `~/.config/kerf` elsewhere. It is made at the start.
//!
//! `choose` is a function of its inputs only (no environment, no real profile folder), so the
//! scenarios are tested on temporary folders.

use crate::config::{DEFAULT_CONFIG_FILE, LEGACY_CONFIG_FILE};
use std::ffi::OsString;
use std::path::{Path, PathBuf};

/// The environment variable that names a config file, like `--config` (which wins over it).
pub const CONFIG_ENV: &str = "KERF_CONFIG";

/// The folder's name inside the per-user configuration folder.
const USER_FOLDER: &str = "kerf";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    Windows,
    Mac,
    Unix,
}

impl Platform {
    pub fn current() -> Self {
        if cfg!(windows) {
            Platform::Windows
        } else if cfg!(target_os = "macos") {
            Platform::Mac
        } else {
            Platform::Unix
        }
    }
}

/// Everything `choose` looks at.
#[derive(Debug, Clone, Default)]
pub struct Places {
    /// `--config`
    pub explicit: Option<PathBuf>,
    /// `KERF_CONFIG`
    pub from_env: Option<PathBuf>,
    /// the folder of the running executable
    pub exe_dir: Option<PathBuf>,
    /// the per-user folder (`user_dir_for`)
    pub user_dir: Option<PathBuf>,
    /// the working directory: only looked at to say that a file there is not used
    pub cwd: Option<PathBuf>,
    /// folders (and everything below them) that are never written to on our own account
    pub system_roots: Vec<PathBuf>,
}

impl Places {
    /// The real machine.
    pub fn from_environment(explicit: Option<&Path>) -> Self {
        let get = |name: &str| std::env::var_os(name);
        let platform = Platform::current();
        Places {
            explicit: explicit.map(Path::to_path_buf),
            from_env: get(CONFIG_ENV)
                .filter(|value| !value.is_empty())
                .map(PathBuf::from),
            exe_dir: std::env::current_exe()
                .ok()
                .and_then(|exe| exe.parent().map(Path::to_path_buf)),
            user_dir: user_dir_for(platform, &get),
            cwd: std::env::current_dir().ok(),
            system_roots: system_roots_for(platform, &get),
        }
    }
}

/// Which rule picked the config.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    Explicit,
    Env,
    Portable,
    UserDir,
}

/// What `choose` decided.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Choice {
    pub path: PathBuf,
    pub source: Source,
    /// a config next to the executable that may not be used there, to be copied once into the
    /// per-user folder (`from`, `to`)
    pub copy: Option<(PathBuf, PathBuf)>,
    /// lines for the log, said once the log is open
    pub notes: Vec<String>,
}

/// The per-user configuration folder for `kerf`, or none when the account has no profile
/// variables at all.
pub fn user_dir_for(platform: Platform, get: &dyn Fn(&str) -> Option<OsString>) -> Option<PathBuf> {
    let set = |name: &str| {
        get(name)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
    };
    match platform {
        Platform::Windows => set("APPDATA")
            .or_else(|| set("USERPROFILE").map(|home| home.join("AppData").join("Roaming")))
            .map(|base| base.join(USER_FOLDER)),
        Platform::Mac => set("HOME").map(|home| {
            home.join("Library")
                .join("Application Support")
                .join(USER_FOLDER)
        }),
        Platform::Unix => set("XDG_CONFIG_HOME")
            // the specification: a relative path in the variable is invalid and ignored
            .filter(|dir| dir.is_absolute() || dir.to_string_lossy().starts_with('/'))
            .or_else(|| set("HOME").map(|home| home.join(".config")))
            .map(|base| base.join(USER_FOLDER)),
    }
}

/// System and program folders: a desk never keeps its files in one, whatever the rights say (an
/// administrator can write to `Program Files`, and an update or a repair tool may wipe it).
pub fn system_roots_for(
    platform: Platform,
    get: &dyn Fn(&str) -> Option<OsString>,
) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    match platform {
        Platform::Windows => {
            for name in [
                "SystemRoot",
                "windir",
                "ProgramFiles",
                "ProgramFiles(x86)",
                "ProgramW6432",
            ] {
                if let Some(value) = get(name).filter(|value| !value.is_empty()) {
                    roots.push(PathBuf::from(value));
                }
            }
            // where Windows puts them when the variables are missing (a service, a stripped
            // environment)
            for fixed in [
                r"C:\Windows",
                r"C:\Program Files",
                r"C:\Program Files (x86)",
            ] {
                roots.push(PathBuf::from(fixed));
            }
        }
        Platform::Mac | Platform::Unix => {
            for fixed in [
                "/usr",
                "/bin",
                "/sbin",
                "/lib",
                "/lib64",
                "/opt",
                "/etc",
                "/System",
                "/Applications",
                "/Library",
            ] {
                roots.push(PathBuf::from(fixed));
            }
        }
    }
    roots
}

/// The path as text for comparing: slashes forward, no `\\?\` prefix, `.` and `..` resolved,
/// lower case (Windows compares names without case, and over-refusing on a case-sensitive file
/// system only moves a desk to the per-user folder), no trailing slash.
fn comparable(path: &Path) -> String {
    let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let text = resolved.to_string_lossy().replace('\\', "/");
    let text = text.trim_start_matches("//?/");
    let mut parts: Vec<&str> = Vec::new();
    for part in text.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    let joined = parts.join("/").to_lowercase();
    if text.starts_with('/') {
        format!("/{joined}")
    } else {
        joined
    }
}

/// Whether `dir` is one of `roots` or below one, or inside an application bundle (`*.app`).
pub fn is_system_dir(dir: &Path, roots: &[PathBuf]) -> bool {
    let dir = comparable(dir);
    if dir.split('/').any(|part| part.ends_with(".app")) {
        return true;
    }
    roots.iter().any(|root| {
        let root = comparable(root);
        !root.is_empty()
            && (dir == root
                || dir
                    .strip_prefix(&root)
                    .is_some_and(|rest| rest.starts_with('/')))
    })
}

/// Whether a file can really be made, written and removed in `dir`. The attributes of a folder
/// say little (Windows has none for "read-only" that stops a new file; a share or an ACL does).
pub fn write_probe(dir: &Path) -> bool {
    use std::io::Write;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let probe = dir.join(format!(".kerf-write-probe-{}-{stamp}", std::process::id()));
    let made = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
        .and_then(|mut file| file.write_all(b"kerf"));
    let removed = made.is_ok() && std::fs::remove_file(&probe).is_ok();
    if made.is_ok() && !removed {
        let _ = std::fs::remove_file(&probe);
    }
    removed
}

/// The config in use. `writable` says whether a file can be written in a folder
/// (`write_probe`, or a stand-in in a test).
pub fn choose(places: &Places, writable: &dyn Fn(&Path) -> bool) -> Choice {
    if let Some(path) = &places.explicit {
        return Choice {
            path: path.clone(),
            source: Source::Explicit,
            copy: None,
            notes: Vec::new(),
        };
    }
    if let Some(path) = &places.from_env {
        return Choice {
            path: path.clone(),
            source: Source::Env,
            copy: None,
            notes: Vec::new(),
        };
    }
    let mut notes = Vec::new();
    let mut refused: Option<PathBuf> = None;
    if let Some(exe_dir) = &places.exe_dir {
        let beside = [DEFAULT_CONFIG_FILE, LEGACY_CONFIG_FILE]
            .into_iter()
            .map(|name| exe_dir.join(name))
            .find(|path| path.is_file());
        if let Some(found) = beside {
            if is_system_dir(exe_dir, &places.system_roots) {
                notes.push(format!(
                    "{} sits in a system or program folder, which KERF does not write to: its settings are kept in your user folder instead.",
                    found.display()
                ));
                refused = Some(found);
            } else if !writable(exe_dir) {
                notes.push(format!(
                    "{} sits in a folder KERF cannot write to ({}): its settings are kept in your user folder instead.",
                    found.display(),
                    exe_dir.display()
                ));
                refused = Some(found);
            } else {
                notes.extend(unused_in_cwd(places, &found));
                return Choice {
                    path: found,
                    source: Source::Portable,
                    copy: None,
                    notes,
                };
            }
        }
    }
    let user = match &places.user_dir {
        Some(dir) => dir.clone(),
        None => {
            // No profile variables at all (a stripped service environment): the temporary
            // folder of the account is the last place that can be written, and it is said.
            let fallback = std::env::temp_dir().join(USER_FOLDER);
            notes.push(format!(
                "no user profile folder is known here (APPDATA or HOME is not set): the settings go to {}, which the system may clear. Set KERF_CONFIG or pass --config to keep them elsewhere.",
                fallback.display()
            ));
            fallback
        }
    };
    let path = user.join(DEFAULT_CONFIG_FILE);
    let copy = refused.and_then(|from| {
        let there = [DEFAULT_CONFIG_FILE, LEGACY_CONFIG_FILE]
            .into_iter()
            .any(|name| user.join(name).exists());
        let name = from.file_name()?.to_os_string();
        (!there).then(|| (from, user.join(name)))
    });
    notes.extend(unused_in_cwd(places, &path));
    Choice {
        path,
        source: Source::UserDir,
        copy,
        notes,
    }
}

/// A `kerf.toml` in the working directory is not looked for any more: one line says so when one
/// is there and is not the file in use.
fn unused_in_cwd(places: &Places, in_use: &Path) -> Option<String> {
    let cwd = places.cwd.as_ref()?;
    let found = [DEFAULT_CONFIG_FILE, LEGACY_CONFIG_FILE]
        .into_iter()
        .map(|name| cwd.join(name))
        .find(|path| path.is_file())?;
    if comparable(&found) == comparable(in_use) {
        return None;
    }
    Some(format!(
        "{} in the working directory is not used (KERF reads {}). To use it, start KERF with --config {}.",
        found.display(),
        in_use.display(),
        found.display()
    ))
}

/// What a start does about the folder of a chosen config before anything is opened in it: makes
/// the per-user folder, and copies an unusable config next to the executable into it once.
/// Returns the log lines (what was copied, what could not be done).
pub fn prepare(choice: &Choice) -> Vec<String> {
    let mut lines = choice.notes.clone();
    if choice.source != Source::UserDir {
        return lines;
    }
    let Some(folder) = choice.path.parent() else {
        return lines;
    };
    if let Err(error) = std::fs::create_dir_all(folder) {
        lines.push(format!(
            "cannot make the folder {} ({error}): KERF runs, but saves nothing there. Pass --config with a path in a folder you can write to.",
            folder.display()
        ));
        return lines;
    }
    if let Some((from, to)) = &choice.copy {
        match std::fs::copy(from, to) {
            Ok(_) => {
                lines.push(format!(
                    "copied {} to {} (once): this copy is the one in use now, and the original stays where it was.",
                    from.display(),
                    to.display()
                ));
                lines.extend(left_behind(from, to));
            }
            Err(error) => lines.push(format!(
                "could not copy {} to {} ({error}): KERF starts on the defaults in {}.",
                from.display(),
                to.display(),
                folder.display()
            )),
        }
    }
    lines
}

/// Key material is not copied by KERF on its own: a line names what stayed behind, so that the
/// person moves it knowingly (or makes a new agent key in Setup).
fn left_behind(from: &Path, to: &Path) -> Option<String> {
    let old = from.parent()?;
    let names: Vec<String> = std::fs::read_dir(old)
        .ok()?
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| {
            (name.ends_with(".key") && name.contains("agent"))
                || name == crate::keystore::VAULT_FILE
        })
        .collect();
    if names.is_empty() {
        return None;
    }
    Some(format!(
        "key files were not copied: {} stay in {}. Copy them next to {} to keep using this agent, or make a new agent key in Setup.",
        names.join(", "),
        old.display(),
        to.display()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "kerf-places-{tag}-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn env_of<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<OsString> + 'a {
        move |name| {
            pairs
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| OsString::from(value))
        }
    }

    fn places(user: &Path) -> Places {
        Places {
            user_dir: Some(user.to_path_buf()),
            ..Places::default()
        }
    }

    #[test]
    fn user_folder_per_platform() {
        let windows = env_of(&[("APPDATA", r"C:\Users\ann\AppData\Roaming")]);
        assert_eq!(
            user_dir_for(Platform::Windows, &windows),
            Some(PathBuf::from(r"C:\Users\ann\AppData\Roaming").join("kerf"))
        );
        // no APPDATA: the profile folder says where Roaming is
        let profile = env_of(&[("USERPROFILE", r"C:\Users\ann")]);
        assert_eq!(
            user_dir_for(Platform::Windows, &profile),
            Some(
                PathBuf::from(r"C:\Users\ann")
                    .join("AppData")
                    .join("Roaming")
                    .join("kerf")
            )
        );
        let mac = env_of(&[("HOME", "/Users/ann")]);
        assert_eq!(
            user_dir_for(Platform::Mac, &mac),
            Some(
                PathBuf::from("/Users/ann")
                    .join("Library")
                    .join("Application Support")
                    .join("kerf")
            )
        );
        let xdg = env_of(&[("XDG_CONFIG_HOME", "/srv/ann/cfg"), ("HOME", "/home/ann")]);
        assert_eq!(
            user_dir_for(Platform::Unix, &xdg),
            Some(PathBuf::from("/srv/ann/cfg").join("kerf"))
        );
        // a relative or empty XDG_CONFIG_HOME is ignored
        for bad in ["", "relative/dir"] {
            let pairs = [("XDG_CONFIG_HOME", bad), ("HOME", "/home/ann")];
            assert_eq!(
                user_dir_for(Platform::Unix, &env_of(&pairs)),
                Some(PathBuf::from("/home/ann").join(".config").join("kerf")),
                "{bad:?}"
            );
        }
        assert_eq!(user_dir_for(Platform::Unix, &env_of(&[])), None);
        assert_eq!(user_dir_for(Platform::Windows, &env_of(&[])), None);
    }

    #[test]
    fn system_and_program_folders_are_recognised() {
        let windows = system_roots_for(
            Platform::Windows,
            &env_of(&[
                ("SystemRoot", r"D:\WINNT"),
                ("ProgramFiles", r"D:\Programs"),
            ]),
        );
        for dir in [
            r"C:\WINDOWS\system32",
            r"c:\windows",
            r"C:\Program Files\KERF",
            r"C:\Program Files (x86)\KERF\bin",
            r"D:\WINNT\System32",
            r"D:\Programs\KERF",
            r"\\?\C:\Windows\System32",
            r"C:\Users\ann\..\..\Windows\System32",
        ] {
            assert!(is_system_dir(Path::new(dir), &windows), "{dir}");
        }
        for dir in [
            r"C:\Users\ann\Downloads\KERF",
            r"D:\KERF",
            r"C:\Windows-backup\KERF",
            r"C:\Program Files Extra\KERF",
        ] {
            assert!(!is_system_dir(Path::new(dir), &windows), "{dir}");
        }
        let unix = system_roots_for(Platform::Unix, &env_of(&[]));
        for dir in [
            "/usr/local/bin",
            "/usr",
            "/bin",
            "/opt/kerf",
            "/Applications/KERF.app/Contents/MacOS",
            "/home/ann/Apps/KERF.app/Contents/MacOS",
        ] {
            assert!(is_system_dir(Path::new(dir), &unix), "{dir}");
        }
        for dir in [
            "/home/ann/kerf",
            "/srv/kerf",
            "/usrx/kerf",
            "/Users/ann/kerf",
        ] {
            assert!(!is_system_dir(Path::new(dir), &unix), "{dir}");
        }
    }

    #[test]
    fn the_write_probe_tells_a_folder_from_a_missing_one_and_leaves_nothing() {
        let dir = scratch("probe");
        assert!(write_probe(&dir));
        assert_eq!(
            std::fs::read_dir(&dir).unwrap().count(),
            0,
            "probe left behind"
        );
        assert!(!write_probe(&dir.join("never-made")));
        // a file where the folder should be
        let file = dir.join("file");
        std::fs::write(&file, "x").unwrap();
        assert!(!write_probe(&file));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_flag_and_then_the_variable_win() {
        let dir = scratch("explicit");
        let exe = dir.join("exe");
        std::fs::create_dir_all(&exe).unwrap();
        std::fs::write(exe.join(DEFAULT_CONFIG_FILE), "").unwrap();
        let mut places = places(&dir.join("user"));
        places.exe_dir = Some(exe);
        places.from_env = Some(dir.join("from-env.toml"));
        places.explicit = Some(PathBuf::from("x/y.toml"));
        let chosen = choose(&places, &|_| true);
        assert_eq!(chosen.path, PathBuf::from("x/y.toml"));
        assert_eq!(chosen.source, Source::Explicit);
        places.explicit = None;
        let chosen = choose(&places, &|_| true);
        assert_eq!(chosen.path, dir.join("from-env.toml"));
        assert_eq!(chosen.source, Source::Env);
        assert!(chosen.copy.is_none() && chosen.notes.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn portable_mode_uses_the_config_beside_a_writable_executable() {
        let dir = scratch("portable");
        let exe = dir.join("kerf-portable");
        std::fs::create_dir_all(&exe).unwrap();
        std::fs::write(exe.join(DEFAULT_CONFIG_FILE), "").unwrap();
        let mut places = places(&dir.join("user"));
        places.exe_dir = Some(exe.clone());
        let chosen = choose(&places, &write_probe);
        assert_eq!(chosen.path, exe.join(DEFAULT_CONFIG_FILE));
        assert_eq!(chosen.source, Source::Portable);
        assert!(chosen.copy.is_none());
        // the per-user folder is not made for a portable desk
        assert!(prepare(&chosen).is_empty());
        assert!(!dir.join("user").exists());
        // the older name beside the executable is found too (and kerf.toml wins over it)
        std::fs::remove_file(exe.join(DEFAULT_CONFIG_FILE)).unwrap();
        std::fs::write(exe.join(LEGACY_CONFIG_FILE), "").unwrap();
        let chosen = choose(&places, &write_probe);
        assert_eq!(chosen.path, exe.join(LEGACY_CONFIG_FILE));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn no_config_beside_the_executable_means_the_user_folder_never_the_working_directory() {
        let dir = scratch("none");
        let (exe, cwd, user) = (dir.join("exe"), dir.join("cwd"), dir.join("user"));
        std::fs::create_dir_all(&exe).unwrap();
        std::fs::create_dir_all(&cwd).unwrap();
        let mut places = places(&user);
        places.exe_dir = Some(exe.clone());
        places.cwd = Some(cwd.clone());
        let chosen = choose(&places, &write_probe);
        assert_eq!(chosen.path, user.join(DEFAULT_CONFIG_FILE));
        assert_eq!(chosen.source, Source::UserDir);
        assert!(chosen.notes.is_empty(), "{:?}", chosen.notes);
        // a kerf.toml in the working directory is ignored, with one line that says so
        std::fs::write(cwd.join(DEFAULT_CONFIG_FILE), "").unwrap();
        let chosen = choose(&places, &write_probe);
        assert_eq!(chosen.path, user.join(DEFAULT_CONFIG_FILE));
        assert_eq!(chosen.notes.len(), 1, "{:?}", chosen.notes);
        assert!(chosen.notes[0].contains("not used"), "{:?}", chosen.notes);
        assert!(chosen.notes[0].contains("--config"), "{:?}", chosen.notes);
        // the working directory that is the executable's own folder and holds the file in use
        // is no hint at all
        places.exe_dir = Some(cwd.clone());
        let chosen = choose(&places, &write_probe);
        assert_eq!(chosen.source, Source::Portable);
        assert!(chosen.notes.is_empty(), "{:?}", chosen.notes);
        // preparing makes the folder, and the second start finds it there
        places.exe_dir = Some(exe);
        let chosen = choose(&places, &write_probe);
        assert!(!user.exists());
        prepare(&chosen);
        assert!(user.is_dir());
        prepare(&chosen);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_config_in_a_system_folder_is_refused_and_copied_once() {
        let dir = scratch("refused");
        let (exe, user) = (dir.join("Program Files").join("KERF"), dir.join("user"));
        std::fs::create_dir_all(&exe).unwrap();
        std::fs::write(exe.join(DEFAULT_CONFIG_FILE), "network = \"testnet\"\n").unwrap();
        std::fs::write(exe.join("kerf-agent-mainnet.key"), "00").unwrap();
        let mut places = places(&user);
        places.exe_dir = Some(exe.clone());
        places.system_roots = vec![dir.join("Program Files")];
        // writable as far as the probe goes: the folder is refused for what it is
        let chosen = choose(&places, &|_| true);
        assert_eq!(chosen.path, user.join(DEFAULT_CONFIG_FILE));
        assert_eq!(chosen.source, Source::UserDir);
        assert_eq!(
            chosen.copy,
            Some((
                exe.join(DEFAULT_CONFIG_FILE),
                user.join(DEFAULT_CONFIG_FILE)
            ))
        );
        assert!(
            chosen
                .notes
                .iter()
                .any(|n| n.contains("system or program folder")),
            "{:?}",
            chosen.notes
        );
        let lines = prepare(&chosen);
        assert!(
            lines
                .iter()
                .any(|l| l.contains("copied") && l.contains("once")),
            "{lines:?}"
        );
        assert!(
            lines
                .iter()
                .any(|l| l.contains("key files were not copied")
                    && l.contains("kerf-agent-mainnet.key")),
            "{lines:?}"
        );
        assert_eq!(
            std::fs::read_to_string(user.join(DEFAULT_CONFIG_FILE)).unwrap(),
            "network = \"testnet\"\n"
        );
        assert!(
            !user.join("kerf-agent-mainnet.key").exists(),
            "a key was copied"
        );
        // the user's copy is theirs from now on: it is never overwritten
        std::fs::write(user.join(DEFAULT_CONFIG_FILE), "network = \"mainnet\"\n").unwrap();
        let again = choose(&places, &|_| true);
        assert!(again.copy.is_none(), "{again:?}");
        prepare(&again);
        assert_eq!(
            std::fs::read_to_string(user.join(DEFAULT_CONFIG_FILE)).unwrap(),
            "network = \"mainnet\"\n"
        );
        // an older name already in the user folder counts as "there" as well
        std::fs::remove_file(user.join(DEFAULT_CONFIG_FILE)).unwrap();
        std::fs::write(user.join(LEGACY_CONFIG_FILE), "").unwrap();
        assert!(choose(&places, &|_| true).copy.is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_folder_that_cannot_be_written_is_refused_too() {
        let dir = scratch("unwritable");
        let (exe, user) = (dir.join("exe"), dir.join("user"));
        std::fs::create_dir_all(&exe).unwrap();
        std::fs::write(exe.join(LEGACY_CONFIG_FILE), "").unwrap();
        let mut places = places(&user);
        places.exe_dir = Some(exe.clone());
        let chosen = choose(&places, &|_| false);
        assert_eq!(chosen.source, Source::UserDir);
        assert_eq!(
            chosen.copy,
            Some((exe.join(LEGACY_CONFIG_FILE), user.join(LEGACY_CONFIG_FILE)))
        );
        assert!(
            chosen.notes.iter().any(|n| n.contains("cannot write to")),
            "{:?}",
            chosen.notes
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn without_a_profile_folder_the_temporary_one_is_said() {
        let chosen = choose(&Places::default(), &|_| true);
        assert_eq!(chosen.source, Source::UserDir);
        assert!(chosen.path.starts_with(std::env::temp_dir()));
        assert!(
            chosen.notes.iter().any(|n| n.contains("no user profile")),
            "{:?}",
            chosen.notes
        );
    }
}
