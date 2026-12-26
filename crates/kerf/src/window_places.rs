// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Where each window of the desk was when it was last moved or sized (v1.3.1): the monitor it was
//! on, its corner and its size, so that the desk and every panel in a window of its own open where
//! they were left. `window-places.json` in the webview's folder.
//!
//! A window is known by what it shows, not by a number: the desk's own window is `main`, a pop-out
//! is the `pop`, `kind` and `coin` of its address (`chart-BTC`, `dom-ETH`, `panel-xray`,
//! `positions`). A window of a market is remembered a second time under its panel alone (`dom`):
//! the book of another market, opened tomorrow, stands where the book stood today. The corner is in
//! physical pixels of the virtual desktop (what the system reports and takes back whatever the
//! scale of the monitor), the size in logical pixels (a window carried to a monitor of another
//! scale keeps the size of its content). A place none of the monitors of this start holds any more
//! (the second monitor is unplugged, the corner is off every screen) is not used: the window opens
//! on the main monitor at the default size, and its next move is remembered again.
//!
//! No window and no webview in here: the shell (`shell.rs`, Windows and macOS builds) asks and tells,
//! and this is built and tested on every platform.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

pub const FILE: &str = "window-places.json";

/// The least of a window's title bar that has to be on a screen for its place to be used: wide
/// enough to grab, as tall as a title bar.
const GRAB_W: i32 = 120;
const GRAB_H: i32 = 32;

/// How far left of its monitor the corner of a window that stands on the monitor's edge is,
/// physical pixels, at most. Windows counts the invisible frame it resizes a window by as the
/// window: one snapped to the left half of a screen (Win+Left) says x = -7, and -14 on a monitor
/// of 200 %.
const FRAME: i32 = 16;

/// The smallest and the largest size taken from the file (logical px): a hand-edited or damaged
/// file cannot open a window of nothing or of a million pixels.
const MIN_W: f64 = 200.0;
const MIN_H: f64 = 150.0;
const MAX_SIDE: f64 = 16_384.0;

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Place {
    /// the window's outer corner, physical pixels of the virtual desktop
    pub x: i32,
    pub y: i32,
    /// the size of the content, logical pixels
    pub w: f64,
    pub h: f64,
    #[serde(default)]
    pub maximized: bool,
}

/// A monitor: its corner and size in physical pixels of the virtual desktop.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Screen {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
}

impl Place {
    /// A place read from the file is usable: finite numbers, a size a window can have.
    pub fn sane(&self) -> bool {
        self.w.is_finite()
            && self.h.is_finite()
            && (MIN_W..=MAX_SIDE).contains(&self.w)
            && (MIN_H..=MAX_SIDE).contains(&self.h)
    }

    /// One of the monitors holds enough of the window's title bar to grab it: its left end,
    /// `GRAB_W` by `GRAB_H` physical pixels from the corner, less the invisible frame (`FRAME`).
    pub fn on_a_screen(&self, screens: &[Screen]) -> bool {
        let (x0, y0) = (i64::from(self.x), i64::from(self.y));
        let (x1, y1) = (x0 + i64::from(GRAB_W), y0 + i64::from(GRAB_H));
        screens.iter().any(|s| {
            let (sx0, sy0) = (i64::from(s.x), i64::from(s.y));
            let (sx1, sy1) = (sx0 + i64::from(s.w), sy0 + i64::from(s.h));
            // the whole grab area inside the monitor (a maximised window's corner is a few
            // pixels off its screen: that is the flag's business, not the corner's)
            x0 + i64::from(FRAME) >= sx0 && y0 >= sy0 && x1 <= sx1 && y1 <= sy1
        })
    }
}

/// What is remembered of a window that was moved or sized. `now`: its corner and size as they are.
/// A maximised window keeps the place it had `before`, with the flag: the place it is restored to.
/// One that is maximised and was never placed (a first start) is restored to `size`, the default,
/// on the monitor it stands on: its own size is the whole screen's. `None`: nothing to remember.
pub fn to_remember(
    maximized: bool,
    before: Option<Place>,
    now: Option<Place>,
    monitor: Option<(i32, i32)>,
    size: (f64, f64),
) -> Option<Place> {
    let place = if !maximized {
        now?
    } else if let Some(before) = before {
        before
    } else {
        let (x, y) = monitor?;
        Place {
            x: x + STEP * 2,
            y: y + STEP * 2,
            w: size.0,
            h: size.1,
            maximized,
        }
    };
    Some(Place { maximized, ..place })
}

/// What a pop-out is remembered under, from its address: `pop`, then `kind`, then `coin`, as
/// the address spells them (a coin stays percent-encoded: the names are only compared). `None`:
/// not a pop-out.
///
/// The two names of a pop-out: its own (`dom-BTC`) and its panel's on any market (`dom`); the
/// same twice for a window that shows no market.
pub fn keys_of(url: &str) -> Option<(String, String)> {
    let query = url.split_once('?')?.1;
    let query = query.split('#').next().unwrap_or(query);
    let get = |name: &str| {
        query.split('&').find_map(|pair| {
            let (key, value) = pair.split_once('=')?;
            (key == name && !value.is_empty()).then_some(value)
        })
    };
    let clean = |value: &str| {
        value
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || "._%:@-".contains(*c))
            .take(48)
            .collect::<String>()
    };
    let mut panel = clean(get("pop")?);
    if panel.is_empty() {
        return None;
    }
    if let Some(kind) = get("kind").map(clean).filter(|v| !v.is_empty()) {
        panel.push('-');
        panel.push_str(&kind);
    }
    let own = match get("coin").map(clean).filter(|v| !v.is_empty()) {
        Some(coin) => format!("{panel}-{coin}"),
        None => panel.clone(),
    };
    Some((own, panel))
}

/// How far a window is moved from a corner another open window already has, physical pixels:
/// down and to the right, a title bar's height.
pub const STEP: i32 = 32;

/// `place` moved off the corners in `taken` (the windows that are open now): a second window of
/// a panel never opens exactly over the first. At most eight steps.
pub fn clear_of(place: Place, taken: &[(i32, i32)]) -> Place {
    let mut at = place;
    for _ in 0..8 {
        let covered = taken
            .iter()
            .any(|(x, y)| (x - at.x).abs() < 8 && (y - at.y).abs() < 8);
        if !covered {
            break;
        }
        at.x += STEP;
        at.y += STEP;
    }
    at
}

#[derive(Default, Serialize, Deserialize)]
struct Stored {
    #[serde(default)]
    v: u32,
    #[serde(default)]
    windows: BTreeMap<String, Place>,
}

/// The places of this desk, read once and written when one changes.
pub struct Places {
    path: PathBuf,
    windows: BTreeMap<String, Place>,
    dirty: bool,
}

/// No more windows than this are remembered: the oldest keys (by name) go first. A desk has a
/// dozen kinds of window and a few markets of each.
const KEEP: usize = 200;

impl Places {
    /// The file of `dir`; a missing or unreadable one is an empty memory, never an error.
    pub fn load(dir: &Path) -> Self {
        let path = dir.join(FILE);
        let windows = std::fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Stored>(&bytes).ok())
            .map(|stored| {
                stored
                    .windows
                    .into_iter()
                    .filter(|(_, place)| place.sane())
                    .collect()
            })
            .unwrap_or_default();
        Places {
            path,
            windows,
            dirty: false,
        }
    }

    /// The place of `key`, when one of `screens` still holds it.
    pub fn usable(&self, key: &str, screens: &[Screen]) -> Option<Place> {
        self.windows
            .get(key)
            .copied()
            .filter(|place| place.on_a_screen(screens))
    }

    /// The place as it is kept, whatever the screens (the size is taken even when the corner is
    /// not).
    pub fn get(&self, key: &str) -> Option<Place> {
        self.windows.get(key).copied()
    }

    /// Remembers `place`; true when it is new.
    pub fn set(&mut self, key: &str, place: Place) -> bool {
        if !place.sane() || self.windows.get(key) == Some(&place) {
            return false;
        }
        self.windows.insert(key.to_string(), place);
        while self.windows.len() > KEEP {
            let Some(first) = self.windows.keys().next().cloned() else {
                break;
            };
            self.windows.remove(&first);
        }
        self.dirty = true;
        true
    }

    pub fn dirty(&self) -> bool {
        self.dirty
    }

    /// Writes the file when something changed: a new file beside it, then renamed over it, so a
    /// stop in the middle leaves the old one whole. A failure is a line in the log; the next
    /// change tries again.
    pub fn save(&mut self) {
        if !self.dirty {
            return;
        }
        let stored = Stored {
            v: 1,
            windows: self.windows.clone(),
        };
        let written = serde_json::to_vec_pretty(&stored)
            .map_err(|e| e.to_string())
            .and_then(|bytes| {
                let tmp = self.path.with_extension("json.tmp");
                std::fs::write(&tmp, bytes)
                    .and_then(|()| std::fs::rename(&tmp, &self.path))
                    .map_err(|e| e.to_string())
            });
        match written {
            Ok(()) => self.dirty = false,
            Err(error) => tracing::warn!("the places of the windows were not saved: {error}"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ONE: [Screen; 1] = [Screen {
        x: 0,
        y: 0,
        w: 1920,
        h: 1080,
    }];
    const TWO: [Screen; 2] = [
        Screen {
            x: 0,
            y: 0,
            w: 1920,
            h: 1080,
        },
        // a second monitor on the left, of another size
        Screen {
            x: -2560,
            y: -200,
            w: 2560,
            h: 1440,
        },
    ];

    fn key_of(url: &str) -> Option<String> {
        keys_of(url).map(|(own, _)| own)
    }

    fn place(x: i32, y: i32) -> Place {
        Place {
            x,
            y,
            w: 960.0,
            h: 620.0,
            maximized: false,
        }
    }

    #[test]
    fn a_pop_out_is_known_by_what_it_shows() {
        assert_eq!(
            key_of("http://127.0.0.1:8787/?pop=chart&coin=BTC&interval=5m").as_deref(),
            Some("chart-BTC")
        );
        assert_eq!(
            key_of("http://127.0.0.1:8787/?pop=panel&kind=xray").as_deref(),
            Some("panel-xray")
        );
        // a panel of BOTS: a window as every other (ui/src/popout.ts, BOTS_POP_KINDS)
        assert_eq!(
            key_of("http://127.0.0.1:8787/?pop=panel&kind=bots-card").as_deref(),
            Some("panel-bots-card")
        );
        assert_eq!(
            key_of("http://127.0.0.1:8787/?k=secret&pop=dom&coin=xyz%3ATSLA").as_deref(),
            Some("dom-xyz%3ATSLA")
        );
        assert_eq!(
            key_of("http://127.0.0.1:8787/?pop=positions#x").as_deref(),
            Some("positions")
        );
        assert_eq!(key_of("http://127.0.0.1:8787/"), None);
        assert_eq!(key_of("http://127.0.0.1:8787/?k=secret"), None);
        // nothing of an address reaches a file name or a log line but letters, digits and . _ % : @ -
        assert_eq!(
            key_of("http://127.0.0.1:8787/?pop=chart&coin=../..\\x").as_deref(),
            Some("chart-....x")
        );
    }

    #[test]
    fn a_window_of_a_market_has_its_panels_name_too() {
        assert_eq!(
            keys_of("http://127.0.0.1:8787/?pop=dom&coin=BTC"),
            Some(("dom-BTC".to_string(), "dom".to_string()))
        );
        assert_eq!(
            keys_of("http://127.0.0.1:8787/?pop=panel&kind=xray"),
            Some(("panel-xray".to_string(), "panel-xray".to_string()))
        );
        assert_eq!(keys_of("http://127.0.0.1:8787/?k=1"), None);
    }

    #[test]
    fn a_second_window_does_not_open_exactly_over_the_first() {
        let first = place(100, 80);
        assert_eq!(clear_of(first, &[]), first);
        assert_eq!(clear_of(first, &[(900, 80)]), first);
        assert_eq!(clear_of(first, &[(100, 80)]), place(132, 112));
        assert_eq!(clear_of(first, &[(103, 78), (132, 112)]), place(164, 144));
    }

    #[test]
    fn a_place_on_a_monitor_that_is_here_is_used() {
        assert!(place(100, 100).on_a_screen(&ONE));
        assert!(place(-2000, 300).on_a_screen(&TWO));
        // the corner of the second monitor itself
        assert!(place(-2560, -200).on_a_screen(&TWO));
    }

    #[test]
    fn a_window_snapped_to_the_left_edge_of_a_monitor_opens_there_again() {
        // Win+Left: the invisible frame is off the screen, 7 px at 100 % and 14 at 200 %
        for frame in [7, 9, 11, 14] {
            assert!(
                place(-frame, 0).on_a_screen(&ONE),
                "{frame} px, one monitor"
            );
            // the left edge of each of two monitors, the one between them too
            assert!(
                place(-frame, 0).on_a_screen(&TWO),
                "{frame} px, the right one"
            );
            assert!(place(-2560 - frame, -200).on_a_screen(&TWO), "{frame} px");
        }
        // a window that is really off the screen is not taken for one at its edge
        assert!(!place(-40, 0).on_a_screen(&ONE));
        // snapped to the left edge of a second monitor on the right, now unplugged
        assert!(!place(1920 - 7, 0).on_a_screen(&ONE));
    }

    #[test]
    fn a_maximised_window_remembers_the_place_it_is_restored_to_not_the_whole_screen() {
        let size = (1536.0, 900.0);
        // what the system says of a maximised window: the screen, a frame off its corner
        let whole = Place {
            x: -8,
            y: -8,
            w: 1920.0,
            h: 1040.0,
            maximized: true,
        };
        // a first start: maximised, never placed. The default size, on the monitor it stands on
        let first = to_remember(true, None, Some(whole), Some((-2560, -200)), size);
        let first = first.expect("a place");
        assert_eq!((first.w, first.h, first.maximized), (1536.0, 900.0, true));
        assert_eq!((first.x, first.y), (-2560 + STEP * 2, -200 + STEP * 2));
        assert!(first.sane() && first.on_a_screen(&TWO));
        // placed before: that place, with the flag, whatever the size is now
        let before = place(300, 200);
        assert_eq!(
            to_remember(true, Some(before), Some(whole), Some((0, 0)), size),
            Some(Place {
                maximized: true,
                ..before
            })
        );
        // restored: where it is now, without the flag
        let restored = to_remember(false, Some(first), Some(place(40, 50)), None, size);
        assert_eq!(restored, Some(place(40, 50)));
        // the system said nothing: nothing is remembered
        assert_eq!(to_remember(true, None, Some(whole), None, size), None);
        assert_eq!(to_remember(false, Some(before), None, None, size), None);
    }

    #[test]
    fn a_place_off_every_monitor_is_not_used() {
        // the second monitor is unplugged
        assert!(!place(-2000, 300).on_a_screen(&ONE));
        // beyond the right edge, below the bottom, above the top
        assert!(!place(1900, 100).on_a_screen(&ONE));
        assert!(!place(100, 1070).on_a_screen(&ONE));
        assert!(!place(100, -40).on_a_screen(&ONE));
        // no monitor at all (a start with none reported)
        assert!(!place(100, 100).on_a_screen(&[]));
    }

    #[test]
    fn a_damaged_size_is_not_a_place() {
        for (w, h) in [
            (0.0, 600.0),
            (960.0, 10.0),
            (f64::NAN, 600.0),
            (960.0, f64::INFINITY),
            (1e9, 600.0),
        ] {
            assert!(!Place {
                x: 0,
                y: 0,
                w,
                h,
                maximized: false
            }
            .sane());
        }
        assert!(place(0, 0).sane());
    }

    #[test]
    fn the_places_survive_a_restart_and_a_damaged_file_is_an_empty_memory() {
        let dir = std::env::temp_dir().join(format!(
            "kerf-places-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let mut places = Places::load(&dir);
        assert!(places.get("chart-BTC").is_none());
        assert!(places.set("chart-BTC", place(-2000, 300)));
        // the same place again is no change, and nothing is written for it
        assert!(!places.set("chart-BTC", place(-2000, 300)));
        assert!(places.dirty());
        places.save();
        assert!(!places.dirty());
        let again = Places::load(&dir);
        assert_eq!(again.get("chart-BTC"), Some(place(-2000, 300)));
        assert_eq!(again.usable("chart-BTC", &TWO), Some(place(-2000, 300)));
        // with the second monitor gone the place is kept but not used
        assert_eq!(again.usable("chart-BTC", &ONE), None);
        std::fs::write(dir.join(FILE), b"{ not json").unwrap();
        assert!(Places::load(&dir).get("chart-BTC").is_none());
        // a size no window can have is dropped at the read
        std::fs::write(
            dir.join(FILE),
            br#"{"v":1,"windows":{"a":{"x":0,"y":0,"w":5,"h":5},"b":{"x":10,"y":10,"w":800,"h":600,"maximized":true}}}"#,
        )
        .unwrap();
        let read = Places::load(&dir);
        assert!(read.get("a").is_none());
        assert_eq!(
            read.get("b"),
            Some(Place {
                x: 10,
                y: 10,
                w: 800.0,
                h: 600.0,
                maximized: true
            })
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
