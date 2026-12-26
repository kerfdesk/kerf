// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The size of the recording as a setting: what the desk offers, whether the disk can hold it, and
//! what a smaller ring would drop, said before anything is deleted.

use super::{segment_start, segments_in, RING_BYTES, RING_BYTES_MAX};
use serde::Serialize;
use std::fs;
use std::path::Path;

pub const MIB: u64 = 1024 * 1024;
pub const GIB: u64 = 1024 * MIB;

/// The sizes Setup offers: the 64 MiB a ring has always had, and 1, 2, 5, 10 and 20 GiB.
pub const CHOICES: [u64; 6] = [RING_BYTES, GIB, 2 * GIB, 5 * GIB, 10 * GIB, 20 * GIB];

/// What one busy market (BTC) adds to the recording in a day: 106 million bytes (101 MiB) in the
/// week to 2026-12-09 (its book once a second, 20 levels a side, is about 49 million of them; its
/// trades the rest). ETH, HYPE and SOL take 57 to 78 million, a quiet market about 57. Setup's
/// "about N days" is made from this.
pub const BUSY_MARKET_BYTES_PER_DAY: u64 = 106_000_000;

/// The disk KERF leaves free when it fills a ring: 2 GiB, or a twentieth of the ring when that is more.
pub fn margin_bytes(ring_bytes: u64) -> u64 {
    (2 * GIB).max(ring_bytes / 20)
}

/// "64 MiB", "1.5 GiB": a size in the words Setup uses. The ring is counted in powers of two
/// (`RING_BYTES` is 64 * 1024 * 1024, a GiB is 1024 MiB), so the words are the binary ones.
pub fn words(bytes: u64) -> String {
    if bytes >= GIB {
        let gb = bytes as f64 / GIB as f64;
        if (gb - gb.round()).abs() < 0.05 {
            format!("{} GiB", gb.round() as u64)
        } else {
            format!("{gb:.1} GiB")
        }
    } else {
        format!("{} MiB", (bytes as f64 / MIB as f64).round() as u64)
    }
}

/// What a ring cut to a smaller size would lose: its oldest segments.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct ShrinkPreview {
    pub bytes_now: u64,
    pub drops_bytes: u64,
    pub drops_segments: u64,
    pub keeps_bytes: u64,
    /// the start of the oldest segment now, and of the oldest one that stays
    pub first_ms: Option<u64>,
    pub keeps_from_ms: Option<u64>,
}

/// The segments that would go when the ring is cut to `cap`: the oldest, until what is left fits.
/// The newest segment is the one being written: it stays.
pub fn shrink_preview(dir: &Path, cap: u64) -> ShrinkPreview {
    let sizes: Vec<(u64, u64)> = segments_in(dir)
        .into_iter()
        .map(|p| {
            (
                segment_start(&p).unwrap_or(0),
                fs::metadata(&p).map(|m| m.len()).unwrap_or(0),
            )
        })
        .collect();
    let bytes_now: u64 = sizes.iter().map(|(_, size)| size).sum();
    let mut preview = ShrinkPreview {
        bytes_now,
        keeps_bytes: bytes_now,
        first_ms: sizes.first().map(|(start, _)| *start),
        keeps_from_ms: sizes.first().map(|(start, _)| *start),
        ..ShrinkPreview::default()
    };
    for (at, (_, size)) in sizes.iter().enumerate() {
        if preview.keeps_bytes <= cap || at + 1 >= sizes.len() {
            break;
        }
        preview.keeps_bytes -= size;
        preview.drops_bytes += size;
        preview.drops_segments += 1;
        preview.keeps_from_ms = sizes.get(at + 1).map(|(start, _)| *start);
    }
    preview
}

/// The disk left on the drive `dir` is on (the folder need not exist yet: its nearest parent does).
#[cfg(windows)]
pub fn free_bytes(dir: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let place = existing(dir)?;
    let wide: Vec<u16> = place.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut available = 0u64;
    // SAFETY: `wide` is a NUL-terminated path that outlives the call and `available` is a valid
    // place for the one number asked for; the other two outputs are not wanted (null is allowed).
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut available,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    (ok != 0).then_some(available)
}

/// The same on the other systems, from `df -Pk` (POSIX: the fourth column is the KiB available).
#[cfg(not(windows))]
pub fn free_bytes(dir: &Path) -> Option<u64> {
    let place = existing(dir)?;
    let out = std::process::Command::new("df")
        .arg("-Pk")
        .arg(place)
        .output()
        .ok()?;
    let text = String::from_utf8(out.stdout).ok()?;
    let line = text.lines().rev().find(|l| !l.trim().is_empty())?;
    let available: u64 = line.split_whitespace().nth(3)?.parse().ok()?;
    available.checked_mul(1024)
}

/// The folder, or the nearest of its parents that exists.
fn existing(dir: &Path) -> Option<&Path> {
    let mut at = Some(dir);
    while let Some(path) = at {
        if path.exists() {
            return Some(path);
        }
        at = path.parent();
    }
    None
}

/// A size asked for, checked: what it takes and what it would drop. `used`: what the ring holds
/// now; `free`: the disk left on its drive (`None`: not known, then only the range is checked).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SizePlan {
    pub bytes: u64,
    /// the disk the ring may take more than it holds now
    pub grows_by: u64,
    pub free_bytes: Option<u64>,
    pub margin_bytes: u64,
    /// set when the new size is under what the ring holds: the history that goes
    pub shrink: Option<ShrinkPreview>,
}

pub fn plan(dir: &Path, wanted: u64, used: u64, free: Option<u64>) -> Result<SizePlan, String> {
    if !(RING_BYTES..=RING_BYTES_MAX).contains(&wanted) {
        return Err(format!(
            "The recording size is from {} to {}.",
            words(RING_BYTES),
            words(RING_BYTES_MAX)
        ));
    }
    let grows_by = wanted.saturating_sub(used);
    let margin = margin_bytes(wanted);
    if let Some(free) = free {
        if free < grows_by.saturating_add(margin) {
            return Err(format!(
                "{} needs up to {} more disk space and this drive has {} free; KERF keeps {} free. Pick a smaller size or free some space.",
                words(wanted),
                words(grows_by),
                words(free),
                words(margin)
            ));
        }
    }
    let shrink = (used > wanted).then(|| shrink_preview(dir, wanted));
    Ok(SizePlan {
        bytes: wanted,
        grows_by,
        free_bytes: free,
        margin_bytes: margin,
        shrink,
    })
}
