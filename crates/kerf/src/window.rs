// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! How a desk is shown: in a window of its own (`shell.rs`, in Windows and macOS builds), in the
//! system browser, or not at all (`--headless`: a desk reached from a browser on this machine).
//! Also what that window needs whatever the platform: the choice at start, the desk's icon, which
//! addresses stay inside the window, and the system notifications made from the desk's alerts.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

/// Which of the desk's events become system notifications (Setup's Desktop notifications, the
/// same switch in Desk Health). The desk's own toasts and its alert list are not touched by it.
///
/// kerf.toml keeps it as the two switches of `[window]` older files already have:
/// `notifications` (off: none at all) and `notify_fills` (on: everything, not only what is
/// critical). The default of both is `Critical`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NotifyMode {
    /// no system notification at all
    Off,
    /// what needs the trader now: the desk's critical alerts (a feed that is lost, an exit that
    /// is stuck, the kill switch, FLATTEN ALL)
    #[default]
    Critical,
    /// every alert of the desk and every fill as well
    All,
}

impl NotifyMode {
    const fn code(self) -> u8 {
        match self {
            NotifyMode::Off => 0,
            NotifyMode::Critical => 1,
            NotifyMode::All => 2,
        }
    }
}

/// The mode in force, for the whole process: read for every event that could become a
/// notification, set at start from kerf.toml and by `POST /api/window/notifications`.
static NOTIFY_MODE: AtomicU8 = AtomicU8::new(NotifyMode::Critical.code());

pub fn set_notify_mode(mode: NotifyMode) {
    NOTIFY_MODE.store(mode.code(), Ordering::SeqCst);
}

pub fn notify_mode() -> NotifyMode {
    match NOTIFY_MODE.load(Ordering::SeqCst) {
        0 => NotifyMode::Off,
        2 => NotifyMode::All,
        _ => NotifyMode::Critical,
    }
}

/// `[window] mode` in kerf.toml.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WindowMode {
    /// a window of its own where the build carries one, else the system browser
    #[default]
    Native,
    /// always the system browser
    Browser,
}

/// `[window]`: how a desk started without `--browser` / `--headless` is shown.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct WindowSection {
    pub mode: WindowMode,
    /// Closing the window keeps the desk running in the tray (its menu has Quit KERF); off, closing
    /// the window stops the desk as QUIT ENGINE does.
    pub close_to_tray: bool,
    /// The desk's critical alerts as system notifications.
    pub notifications: bool,
    /// Every fill of the account as a notification too.
    pub notify_fills: bool,
}

impl Default for WindowSection {
    fn default() -> Self {
        WindowSection {
            mode: WindowMode::Native,
            close_to_tray: true,
            notifications: true,
            notify_fills: false,
        }
    }
}

impl WindowSection {
    /// The two switches as the one choice the desk shows (see [`NotifyMode`]).
    pub fn notify_mode(&self) -> NotifyMode {
        match (self.notifications, self.notify_fills) {
            (false, _) => NotifyMode::Off,
            (true, false) => NotifyMode::Critical,
            (true, true) => NotifyMode::All,
        }
    }

    pub fn set_notify_mode(&mut self, mode: NotifyMode) {
        self.notifications = mode != NotifyMode::Off;
        self.notify_fills = mode == NotifyMode::All;
    }
}

/// Whether this binary carries the native window (Windows and macOS builds with the
/// `native-window` feature, which is on by default).
pub const NATIVE_BUILT: bool = cfg!(kerf_shell);

/// What a launch shows.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Shown {
    Native,
    Browser,
    None,
}

/// The choice at start: `--headless` (or the older `--no-open`) shows nothing, `--browser` the
/// system browser; without them `open_browser = false` in kerf.toml shows nothing, and `[window]
/// mode` picks the window (where the build has it) or the browser.
pub fn shown_for(headless: bool, browser: bool, open_browser: bool, mode: WindowMode) -> Shown {
    if headless {
        Shown::None
    } else if browser {
        Shown::Browser
    } else if !open_browser {
        Shown::None
    } else if mode == WindowMode::Native && NATIVE_BUILT {
        Shown::Native
    } else {
        Shown::Browser
    }
}

/// What the desk shows right now, and why it is not the window it was meant to be.
struct Showing {
    shown: Shown,
    note: Option<String>,
    notifications: bool,
}

static SHOWING: Mutex<Showing> = Mutex::new(Showing {
    shown: Shown::None,
    note: None,
    notifications: false,
});

/// Set at start, and again by the window when it could not be made (the browser opens instead).
pub fn set_shown(shown: Shown, note: Option<String>, notifications: bool) {
    let mut showing = SHOWING.lock().unwrap_or_else(PoisonError::into_inner);
    *showing = Showing {
        shown,
        note,
        notifications,
    };
}

/// Whether this desk shows nothing at all (`--headless`, or `open_browser = false`): a page may
/// still attach to it later (`kerf attach`).
pub fn is_headless() -> bool {
    SHOWING.lock().unwrap_or_else(PoisonError::into_inner).shown == Shown::None
}

/// A headless run says nothing to a page nobody has opened: the core builds no state, book, tape
/// or chart feed while no page listens, and starts again from a full snapshot when one attaches.
static QUIET: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Set once at start by `kerf run --headless`.
pub fn set_quiet(on: bool) {
    QUIET.store(on, std::sync::atomic::Ordering::SeqCst);
}

pub fn is_quiet() -> bool {
    QUIET.load(std::sync::atomic::Ordering::Relaxed)
}

/// `hello.window`: how this desk is shown. `notify_mode` is the trader's choice;
/// `notifications` says whether a system notification can come from this desk right now (its own
/// window is up, could register with the system, and the choice is not Off).
pub fn hello_view() -> Value {
    let showing = SHOWING.lock().unwrap_or_else(PoisonError::into_inner);
    let mode = notify_mode();
    json!({
        "shown": showing.shown,
        "native_built": NATIVE_BUILT,
        "note": showing.note,
        "notify_mode": mode,
        "notifications": showing.notifications && showing.shown == Shown::Native && mode != NotifyMode::Off,
    })
}

/// What the desk tells its window.
pub enum ShellCommand {
    /// The desk listens: the page to show (signed in), and how to stop it or cancel its orders.
    Ready {
        url: String,
        control: DeskControl,
    },
    /// Bring the window to the front (a second launch).
    Show,
    Notify(Toast),
    /// One notification the trader asked for by hand, to see what the desk's look like.
    NotifyProbe,
    /// The desk has stopped: close everything.
    Stopped,
}

/// What the window may ask of the desk.
pub struct DeskControl {
    /// QUIT ENGINE: cancels KERF's working orders, disarms the dead man's switch, stops
    pub stop: Box<dyn Fn() + Send + Sync>,
    /// CANCEL ALL
    pub cancel_all: Box<dyn Fn() + Send + Sync>,
}

/// How the desk reaches its window (a proxy into the window's event loop).
pub type ShellLink = Arc<dyn Fn(ShellCommand) + Send + Sync>;

/// A system notification.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Toast {
    pub title: String,
    pub body: String,
}

/// Longest notification text (the alert list keeps the whole message).
const TOAST_TEXT_MAX: usize = 240;

fn clipped(text: &str) -> String {
    let text: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    if text.chars().count() <= TOAST_TEXT_MAX {
        return text;
    }
    let mut cut: String = text.chars().take(TOAST_TEXT_MAX - 1).collect();
    cut.push('…');
    cut
}

/// Every notification's title starts with the desk's name: whatever the system shows around it
/// (or does not), the text itself says which program speaks.
pub const TOAST_TITLE_PREFIX: &str = "KERF — ";

/// `KERF — <what>`.
pub fn toast_title(what: &str) -> String {
    clipped(&format!("{TOAST_TITLE_PREFIX}{what}"))
}

/// What an alert is about, for its notification's title, from the words the desk's alerts begin
/// with or carry. An alert it does not recognise is a "Critical Alert" (or an "Alert").
fn alert_topic(message: &str, critical: bool) -> &'static str {
    let text = message.to_ascii_lowercase();
    let has = |words: &[&str]| words.iter().any(|word| text.contains(word));
    if has(&["anti-snipe", "shield"]) {
        "Anti-Snipe Shield"
    } else if has(&["flatten"]) {
        "FLATTEN ALL"
    } else if has(&["stuck", "cut short"]) {
        "Stuck Exit"
    } else if has(&["stale_feed", "connection lost", "market data", "feed"]) {
        "Feed Lost"
    } else if has(&["kill switch", "cancel all"]) {
        "Kill Switch"
    } else if has(&["dead man"]) {
        "Dead Man's Switch"
    } else if has(&["guard", "oracle"]) {
        "HIP-3 Guard"
    } else if has(&["stop"]) {
        "Stop"
    } else if critical {
        "Critical Alert"
    } else {
        "Alert"
    }
}

/// The notification for one event of the extension stream (`ext_api::EVENTS`) under `mode`:
/// none at all when it is Off, the desk's critical alerts in Critical, every alert and every
/// fill in All.
pub fn toast_of(event: &str, mode: NotifyMode) -> Option<Toast> {
    if mode == NotifyMode::Off {
        return None;
    }
    let event: Value = serde_json::from_str(event).ok()?;
    let data = &event["data"];
    match event["type"].as_str()? {
        "alert" => {
            let critical = data["level"] == "critical";
            if !critical && mode != NotifyMode::All {
                return None;
            }
            let message = data["message"].as_str().unwrap_or_default();
            // the market the alert is about leads the text, unless the text names it already
            let body = match data["name"].as_str().filter(|n| !n.is_empty()) {
                Some(name) if !message.contains(name) => format!("{name}: {message}"),
                _ => message.to_string(),
            };
            Some(Toast {
                title: toast_title(alert_topic(message, critical)),
                body: clipped(&body),
            })
        }
        "fill" if mode == NotifyMode::All => {
            let side = data["side"].as_str().unwrap_or("?");
            let coin = data["coin"].as_str().unwrap_or("?");
            let number = |v: &Value| {
                v.as_f64()
                    .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
            };
            let (px, sz) = (number(&data["px"]), number(&data["sz"]));
            Some(Toast {
                title: toast_title("Fill"),
                body: clipped(&format!(
                    "{side} {coin}: filled {} at {} ({})",
                    sz.map_or("?".into(), |s| format!("{s}")),
                    px.map_or("?".into(), |p| format!("{p}")),
                    data["liquidity"].as_str().unwrap_or("fill")
                )),
            })
        }
        _ => None,
    }
}

/// Notifications at most this often; what comes in between is summed up once the gap is over.
pub const TOAST_GAP_MS: u64 = 3_000;

/// Spaces notifications out: a burst of alerts (a reconnect, a guard sweep across markets) is one
/// notification and a count, never a wall of them.
#[derive(Debug, Default)]
pub struct ToastGate {
    last_ms: Option<u64>,
    held: u32,
}

impl ToastGate {
    /// Whether `toast` goes out now; held back, it is counted.
    pub fn admit(&mut self, now_ms: u64) -> bool {
        match self.last_ms {
            Some(last) if now_ms.saturating_sub(last) < TOAST_GAP_MS => {
                self.held += 1;
                false
            }
            _ => {
                self.last_ms = Some(now_ms);
                true
            }
        }
    }

    /// When the held-back ones may be summed up (`None`: nothing held).
    pub fn flush_at(&self) -> Option<u64> {
        (self.held > 0).then(|| self.last_ms.unwrap_or(0) + TOAST_GAP_MS)
    }

    /// The summary of what was held back, once the gap is over.
    pub fn flush(&mut self, now_ms: u64) -> Option<Toast> {
        let due = self.flush_at()?;
        if now_ms < due {
            return None;
        }
        let held = std::mem::take(&mut self.held);
        self.last_ms = Some(now_ms);
        Some(Toast {
            title: toast_title("Alerts"),
            body: format!(
                "{held} more notification{} held back. See the desk's alert list.",
                if held == 1 { "" } else { "s" }
            ),
        })
    }
}

/// A page of this desk: `http://<the address it listens on>` and below (a `blob:` URL the page
/// made itself included). Everything else leaves the window.
pub fn is_desk_url(url: &str, addr: &str) -> bool {
    let url = url.strip_prefix("blob:").unwrap_or(url);
    let Some(rest) = url.strip_prefix("http://") else {
        return false;
    };
    let Some(after) = rest.strip_prefix(addr) else {
        return false;
    };
    after.is_empty() || after.starts_with('/') || after.starts_with('?') || after.starts_with('#')
}

/// A link the system browser may open for the user: `https` only, a plain address.
pub fn external_link(url: &str) -> Option<String> {
    let rest = url.strip_prefix("https://")?;
    let host = rest.split(['/', '?', '#']).next().unwrap_or_default();
    let plain = !host.is_empty() && url.len() <= 2_048 && url.chars().all(|c| c.is_ascii_graphic());
    plain.then(|| url.to_string())
}

/// What the desk's page may ask of its window over the webview's IPC channel
/// (`window.ipc.postMessage`). The page never navigates to an outside link itself: it hands the
/// link to the window, which opens it in the system browser, so the webview opens no connection to
/// that host (not even the preconnect Chromium starts for a hovered or pressed link).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PageMessage {
    /// `{"open": "https://..."}`
    OpenExternal(String),
    /// `{"close": true}`: the page of a pop-out was asked to close (its panel was put back on the
    /// desk). A page closes itself, but a window of the desk is the shell's: it closes it. The
    /// desk's own window is never closed this way.
    CloseWindow,
}

/// Longest IPC message the window reads.
const PAGE_MESSAGE_MAX: usize = 8 * 1024;

/// Reads a message of the page sent from `from` (the URL of the page that sent it): only a page
/// of this desk (`addr`) is heard, and only an `https` link it may open.
pub fn page_message(from: &str, addr: &str, body: &str) -> Result<PageMessage, String> {
    if !is_desk_url(from, addr) {
        return Err(format!(
            "a message from {} is not the desk's",
            from.chars().take(120).collect::<String>()
        ));
    }
    if body.len() > PAGE_MESSAGE_MAX {
        return Err(format!("a message of {} bytes is too long", body.len()));
    }
    let value: serde_json::Value =
        serde_json::from_str(body).map_err(|_| "a message that is not JSON".to_string())?;
    if value.get("close") == Some(&serde_json::Value::Bool(true)) {
        return Ok(PageMessage::CloseWindow);
    }
    match value.get("open").and_then(|url| url.as_str()) {
        Some(url) => external_link(url)
            .map(PageMessage::OpenExternal)
            .ok_or_else(|| "only an https link opens in the system browser".to_string()),
        None => Err("an unknown message".into()),
    }
}

/// `text` as an AppleScript string literal (macOS notifications go through `osascript`).
pub fn applescript_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push('"');
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            c if c.is_control() => out.push(' '),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// The desk's icon (`assets/kerf.ico`).
pub const ICON_ICO: &[u8] = include_bytes!("../assets/kerf.ico");

/// The PNG entry of an `.ico` of `size` pixels (the larger sizes of the desk's icon are PNGs).
pub fn ico_png(ico: &[u8], size: u32) -> Option<&[u8]> {
    let u16_at = |at: usize| Some(u16::from_le_bytes(ico.get(at..at + 2)?.try_into().ok()?));
    let u32_at = |at: usize| Some(u32::from_le_bytes(ico.get(at..at + 4)?.try_into().ok()?));
    (0..u16_at(4)? as usize).find_map(|entry| {
        let at = 6 + entry * 16;
        let side = |b: u8| if b == 0 { 256 } else { b as u32 };
        if (side(*ico.get(at)?), side(*ico.get(at + 1)?)) != (size, size) {
            return None;
        }
        let (bytes, offset) = (u32_at(at + 8)? as usize, u32_at(at + 12)? as usize);
        let image = ico.get(offset..offset + bytes)?;
        image.starts_with(b"\x89PNG\r\n\x1a\n").then_some(image)
    })
}

/// The side of the logo a notification carries, in pixels.
pub const TOAST_ICON_PX: u32 = 128;

/// The KERF logo every system notification carries (a PNG of [`TOAST_ICON_PX`]), and the one
/// Windows shows for the sender in its notification settings.
pub fn toast_icon_png() -> Option<&'static [u8]> {
    ico_png(ICON_ICO, TOAST_ICON_PX)
}

/// The `size` x `size` image of an `.ico` as RGBA pixels, from its 32-bit BMP entry.
pub fn ico_rgba(ico: &[u8], size: u32) -> Option<Vec<u8>> {
    let u16_at = |at: usize| Some(u16::from_le_bytes(ico.get(at..at + 2)?.try_into().ok()?));
    let u32_at = |at: usize| Some(u32::from_le_bytes(ico.get(at..at + 4)?.try_into().ok()?));
    let count = u16_at(4)? as usize;
    for entry in 0..count {
        let at = 6 + entry * 16;
        let side = |b: u8| if b == 0 { 256 } else { b as u32 };
        let (w, h) = (side(*ico.get(at)?), side(*ico.get(at + 1)?));
        if (w, h) != (size, size) {
            continue;
        }
        let offset = u32_at(at + 12)? as usize;
        // BITMAPINFOHEADER: 40 bytes, height counts the XOR image and the AND mask
        if u32_at(offset)? != 40 || u16_at(offset + 14)? != 32 {
            return None;
        }
        let pixels = offset + 40;
        let row = size as usize * 4;
        let mut rgba = vec![0u8; row * size as usize];
        for y in 0..size as usize {
            // rows are stored bottom-up
            let source = ico
                .get(pixels + (size as usize - 1 - y) * row..pixels + (size as usize - y) * row)?;
            for (x, bgra) in source.as_chunks::<4>().0.iter().enumerate() {
                let to = y * row + x * 4;
                rgba[to..to + 4].copy_from_slice(&[bgra[2], bgra[1], bgra[0], bgra[3]]);
            }
        }
        return Some(rgba);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_flags_and_the_config_choose_what_a_launch_shows() {
        let native = if NATIVE_BUILT {
            Shown::Native
        } else {
            Shown::Browser
        };
        assert_eq!(shown_for(false, false, true, WindowMode::Native), native);
        assert_eq!(
            shown_for(false, false, true, WindowMode::Browser),
            Shown::Browser
        );
        assert_eq!(
            shown_for(false, true, true, WindowMode::Native),
            Shown::Browser
        );
        assert_eq!(shown_for(true, true, true, WindowMode::Native), Shown::None);
        assert_eq!(
            shown_for(false, false, false, WindowMode::Native),
            Shown::None
        );
        // --browser opens it even with open_browser = false
        assert_eq!(
            shown_for(false, true, false, WindowMode::Native),
            Shown::Browser
        );
    }

    #[test]
    fn only_the_desks_own_pages_stay_in_the_window() {
        let addr = "127.0.0.1:8787";
        for url in [
            "http://127.0.0.1:8787",
            "http://127.0.0.1:8787/",
            "http://127.0.0.1:8787/?k=abc",
            "http://127.0.0.1:8787/#setup",
            "http://127.0.0.1:8787/api/analytics.csv",
            "blob:http://127.0.0.1:8787/2f1e-44",
        ] {
            assert!(is_desk_url(url, addr), "{url}");
        }
        for url in [
            "http://127.0.0.1:87870/",
            "http://127.0.0.1:8788/",
            "http://localhost:8787/",
            "https://127.0.0.1:8787/",
            "http://127.0.0.1:8787.evil.com/",
            "http://127.0.0.1:8787@evil.com/",
            "file:///C:/Windows",
            "javascript:alert(1)",
            "about:blank",
        ] {
            assert!(!is_desk_url(url, addr), "{url}");
        }
    }

    #[test]
    fn only_plain_https_links_go_to_the_browser() {
        assert_eq!(
            external_link("https://app.hyperliquid.xyz/API").as_deref(),
            Some("https://app.hyperliquid.xyz/API")
        );
        for url in [
            "http://example.com/",
            "https://",
            "https:///path",
            "https://a b.com/",
            "file:///etc/passwd",
            "ms-settings:privacy",
            "javascript:alert(1)",
        ] {
            assert_eq!(external_link(url), None, "{url}");
        }
    }

    /// The page's IPC messages: a link goes to the system browser only from the desk's own page
    /// and only as a plain https address; anything else is refused with the reason.
    #[test]
    fn the_page_hands_links_to_the_window() {
        let (addr, desk) = ("127.0.0.1:8787", "http://127.0.0.1:8787/?pop=chart");
        let link = r#"{"open":"https://www.tradingview.com/chart/?symbol=CRYPTO%3ABTCUSD"}"#;
        assert_eq!(
            page_message(desk, addr, link),
            Ok(PageMessage::OpenExternal(
                "https://www.tradingview.com/chart/?symbol=CRYPTO%3ABTCUSD".into()
            ))
        );
        for (from, body, why) in [
            ("http://127.0.0.1:8788/", link, "not the desk's"),
            ("https://evil.example/", link, "not the desk's"),
            (
                desk,
                r#"{"open":"http://example.com"}"#,
                "only an https link",
            ),
            (
                desk,
                r#"{"open":"file:///C:/Windows"}"#,
                "only an https link",
            ),
            (desk, r#"{"open":"https://a b"}"#, "only an https link"),
            (desk, r#"{"open":5}"#, "unknown message"),
            (desk, r#"{"quit":true}"#, "unknown message"),
            (desk, r#"{"close":"yes"}"#, "unknown message"),
            (
                "https://evil.example/",
                r#"{"close":true}"#,
                "not the desk's",
            ),
            (desk, "open https://x", "not JSON"),
        ] {
            let refused = page_message(from, addr, body).unwrap_err();
            assert!(refused.contains(why), "{from} {body}: {refused}");
        }
        // a pop-out that was asked to close asks for its window to go with it
        assert_eq!(
            page_message(desk, addr, r#"{"close":true}"#),
            Ok(PageMessage::CloseWindow)
        );
        let long = format!(r#"{{"open":"https://x/{}"}}"#, "a".repeat(9_000));
        assert!(page_message(desk, addr, &long)
            .unwrap_err()
            .contains("too long"));
    }

    const ALERT: &str = r#"{"type":"alert","t_ms":1,"data":{"level":"critical","coin":"xyz:NVDA","name":"xyz:NVDA","message":"DEPLOYER ORACLE ANOMALY\nmark 4% off"}}"#;
    const INFO: &str = r#"{"type":"alert","t_ms":1,"data":{"level":"info","coin":"BTC","name":"BTC","message":"note"}}"#;
    const FILL: &str = r#"{"type":"fill","t_ms":1,"data":{"coin":"BTC","side":"BUY","px":98000.5,"sz":"0.01","liquidity":"maker"}}"#;

    /// Off sends nothing at all, whatever happens on the desk; Critical (the default) sends the
    /// critical alerts only; All adds the other alerts and every fill.
    #[test]
    fn the_mode_decides_what_becomes_a_notification() {
        use NotifyMode::{All, Critical, Off};
        assert_eq!(NotifyMode::default(), Critical);
        assert_eq!(WindowSection::default().notify_mode(), Critical);
        for event in [ALERT, INFO, FILL, "not json"] {
            assert_eq!(toast_of(event, Off), None, "{event}");
        }
        assert_eq!(
            toast_of(ALERT, Critical),
            Some(Toast {
                title: "KERF — HIP-3 Guard".into(),
                body: "xyz:NVDA: DEPLOYER ORACLE ANOMALY mark 4% off".into()
            })
        );
        assert_eq!(toast_of(INFO, Critical), None);
        assert_eq!(toast_of(FILL, Critical), None);
        assert_eq!(toast_of(ALERT, All), toast_of(ALERT, Critical));
        assert_eq!(
            toast_of(INFO, All),
            Some(Toast {
                title: "KERF — Alert".into(),
                body: "BTC: note".into()
            })
        );
        assert_eq!(
            toast_of(FILL, All),
            Some(Toast {
                title: "KERF — Fill".into(),
                body: "BUY BTC: filled 0.01 at 98000.5 (maker)".into()
            })
        );
        assert_eq!(toast_of("not json", All), None);
        let long = format!(
            r#"{{"type":"alert","t_ms":1,"data":{{"level":"critical","coin":"","name":"","message":"{}"}}}}"#,
            "x".repeat(1_000)
        );
        assert_eq!(
            toast_of(&long, Critical).unwrap().body.chars().count(),
            TOAST_TEXT_MAX
        );
    }

    /// Every notification names KERF in its own title, and says what it is about.
    #[test]
    fn every_title_starts_with_kerf_and_names_the_matter() {
        let critical = |message: &str| {
            let event = json!({ "type": "alert", "t_ms": 1, "data": { "level": "critical", "coin": "", "name": "", "message": message } });
            toast_of(&event.to_string(), NotifyMode::Critical).unwrap()
        };
        for (message, title) in [
            (
                "Anti-Snipe: HYPE on Binance stands +41 bps from Coinbase",
                "KERF — Anti-Snipe Shield",
            ),
            (
                "FLATTEN ALL could not close HYPE: no liquidity",
                "KERF — FLATTEN ALL",
            ),
            (
                "FORCE FLATTEN: closing 2 with reduce-only IOC orders",
                "KERF — FLATTEN ALL",
            ),
            (
                "Chase Exit on HYPE is stuck: no answer for 12 s",
                "KERF — Stuck Exit",
            ),
            (
                "STALE_FEED: the market data connection is silent for 9 s",
                "KERF — Feed Lost",
            ),
            (
                "market data connection lost: reconnecting",
                "KERF — Feed Lost",
            ),
            (
                "PANIC BARRIER: an open was decided before the kill switch of this desk",
                "KERF — Kill Switch",
            ),
            (
                "dead man's switch fired: the exchange canceled all resting orders",
                "KERF — Dead Man's Switch",
            ),
            (
                "could not send protective close: stop rejected",
                "KERF — Stop",
            ),
            ("the trading day is over", "KERF — Critical Alert"),
        ] {
            let toast = critical(message);
            assert_eq!(toast.title, title, "{message}");
            assert!(toast.title.starts_with(TOAST_TITLE_PREFIX));
            assert_eq!(toast.body, message);
        }
        let mut gate = ToastGate::default();
        assert!(gate.admit(0));
        assert!(!gate.admit(1));
        assert_eq!(gate.flush(TOAST_GAP_MS).unwrap().title, "KERF — Alerts");
    }

    /// The logo a notification carries is a real PNG of the desk's icon, of the size asked for.
    #[test]
    fn the_notification_logo_is_a_png_of_the_desks_icon() {
        let png = toast_icon_png().expect("the icon has a PNG of that size");
        assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
        assert_eq!(&png[12..16], b"IHDR");
        let side = |at: usize| u32::from_be_bytes(png[at..at + 4].try_into().unwrap());
        assert_eq!((side(16), side(20)), (TOAST_ICON_PX, TOAST_ICON_PX));
        assert!(png.ends_with(b"IEND\xaeB\x60\x82"), "the file is whole");
        assert!(ico_png(ICON_ICO, 64).is_some());
        assert_eq!(ico_png(ICON_ICO, 48), None, "the small sizes are bitmaps");
        assert_eq!(ico_png(b"not an icon", 64), None);
    }

    /// kerf.toml keeps the choice as the two switches older files have, both ways.
    #[test]
    fn the_mode_is_the_two_switches_of_the_config() {
        for mode in [NotifyMode::Off, NotifyMode::Critical, NotifyMode::All] {
            let mut section = WindowSection::default();
            section.set_notify_mode(mode);
            assert_eq!(section.notify_mode(), mode);
        }
        let old = |notifications, notify_fills| WindowSection {
            notifications,
            notify_fills,
            ..WindowSection::default()
        };
        assert_eq!(old(false, true).notify_mode(), NotifyMode::Off);
        assert_eq!(old(true, true).notify_mode(), NotifyMode::All);
        assert_eq!(
            serde_json::to_value(NotifyMode::Critical).unwrap(),
            json!("critical")
        );
    }

    #[test]
    fn a_burst_is_one_notification_and_a_count() {
        let mut gate = ToastGate::default();
        assert!(gate.admit(10_000));
        assert!(!gate.admit(10_500));
        assert!(!gate.admit(12_000));
        assert_eq!(gate.flush_at(), Some(13_000));
        assert_eq!(gate.flush(12_999), None);
        let summary = gate.flush(13_000).unwrap();
        assert_eq!(
            summary.body,
            "2 more notifications held back. See the desk's alert list."
        );
        assert_eq!(gate.flush_at(), None);
        // the summary counts as a notification: the next alert waits for its own gap
        assert!(!gate.admit(14_000));
        assert!(gate.admit(16_500) || gate.flush(16_500).is_some());
    }

    #[test]
    fn applescript_strings_are_escaped() {
        assert_eq!(
            applescript_text("a \"b\" \\ c\nd"),
            "\"a \\\"b\\\" \\\\ c d\""
        );
    }

    #[test]
    fn the_icon_is_read_from_the_bmp_entries() {
        for size in [16, 32, 48] {
            let rgba = ico_rgba(ICON_ICO, size).expect("a 32-bit BMP entry");
            assert_eq!(rgba.len(), (size * size * 4) as usize);
            assert!(
                rgba.as_chunks::<4>().0.iter().any(|p| p[3] == 255),
                "opaque pixels"
            );
        }
        // the large sizes are PNG entries, which this reader leaves alone
        assert_eq!(ico_rgba(ICON_ICO, 256), None);
        assert_eq!(ico_rgba(&[0, 0, 1], 32), None);
    }
}
