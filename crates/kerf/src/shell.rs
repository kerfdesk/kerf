// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The desk in a window of its own: the system webview (WebView2 on Windows, WKWebView on macOS)
//! showing the desk's local page, a tray icon with its menu, and system notifications for the
//! desk's critical alerts.
//!
//! The page is the one a browser gets, signed in the same way. The window lets it reach nothing but
//! the desk: a navigation or a new window to any other address is refused, an `https` link the user
//! clicks opens in the system browser instead, and a window the page opens on the desk's own
//! address (a pop-out panel) becomes a window of its own. The webview's data (the session cookie,
//! the page's settings) lives in `kerf-webview/` next to the config.
//!
//! The event loop runs on the main thread (macOS requires it); the desk itself runs on a thread of
//! its own and talks to the window through [`ShellLink`].

use crate::window::{
    external_link, ico_rgba, is_desk_url, notify_mode, page_message, set_shown, toast_title,
    DeskControl, NotifyMode, PageMessage, ShellCommand, ShellLink, Shown, Toast, WindowSection,
    ICON_ICO,
};
use crate::window_places as places;
use anyhow::{anyhow, Result};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};
use tao::dpi::{LogicalSize, PhysicalPosition};
use tao::event::{Event, StartCause, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy, EventLoopWindowTarget};
use tao::platform::run_return::EventLoopExtRunReturn;
use tao::window::{Icon, Theme, Window, WindowBuilder, WindowId};
use tray_icon::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tray_icon::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use wry::{NewWindowResponse, PermissionResponse, WebContext, WebView, WebViewBuilder};

/// The webview's own folder next to the config.
pub const WEBVIEW_DIR: &str = "kerf-webview";

/// WebView2 is Chromium: everything it would fetch for itself is switched off (wry's own defaults
/// first: no SmartScreen URL checks, no Office/PDF pop-ups), and with no proxy it does not look for
/// one either (WPAD): the window only ever talks to the desk on loopback. Speculative connections
/// are off too: no preconnect or prefetch for a link under the pointer or pressed
/// (NavigationPredictor, AnchorElementInteraction, the speculation rules heuristics), no
/// prerendering, no DNS prefetch. The desk's page has no outside links in the first place (they go
/// to the window over IPC, see `PageMessage`); this is the second line.
#[cfg(windows)]
const BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,Translate,AutofillServerCommunication,OptimizationHints,MediaRouter,InterestFeedContentSuggestions,CertificateTransparencyComponentUpdater,NavigationPredictor,AnchorElementInteraction,SpeculationRulesPointerDownHeuristics,SpeculationRulesPointerHoverHeuristics,Prerender2,PreloadingHeuristics,LoadingPredictorPrefetch,LoadingPredictorUseOptimizationGuide,PreconnectToSearch --disable-background-networking --disable-component-update --disable-domain-reliability --disable-sync --no-pings --disable-breakpad --no-proxy-server --dns-prefetch-disable";

/// The size of a pop-out the page did not size.
const POP_OUT_SIZE: (f64, f64) = (960.0, 640.0);

/// The size of the desk's own window before it has a remembered one.
const MAIN_SIZE: (f64, f64) = (1536.0, 900.0);

/// The key the desk's own window is remembered under (see [`places`]).
const MAIN_KEY: &str = "main";

/// How often, at most, the places are written while a window is being dragged or sized.
const PLACES_EVERY: Duration = Duration::from_millis(800);

/// How long the window may take to go once the desk has stopped.
const WINDOW_GOES_WITHIN: Duration = Duration::from_secs(10);

/// The page's canvas (`bg-canvas` of the UI, #090A0C): the window and the webview are this colour
/// before the page has painted, so a start never flashes white.
const CANVAS_RGBA: (u8, u8, u8, u8) = (0x09, 0x0A, 0x0C, 0xFF);

/// The desk's window wears a dark title bar whatever the system's theme: a white (light apps) or
/// accent-coloured strip over a dark terminal reads as a broken window.
///
/// Three steps, each one a no-op where the system does not know it:
/// 1. `DWMWA_USE_IMMERSIVE_DARK_MODE` (20; Windows 10 20H1 and later, Windows 11);
/// 2. the same switch under its first number (19; Windows 10 1809 .. 1909), tried when 20 is
///    refused;
/// 3. on Windows 11 (build 22000) the caption, its text and the border get the desk's own colours
///    (`DWMWA_CAPTION_COLOR` 35, `DWMWA_TEXT_COLOR` 36, `DWMWA_BORDER_COLOR` 34), which also
///    beats "Show accent colour on title bars": the switch of step 1 alone leaves an accent
///    caption as it is.
#[cfg(windows)]
mod title_bar {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::Graphics::Dwm::DwmSetWindowAttribute;

    pub const USE_IMMERSIVE_DARK_MODE: u32 = 20;
    pub const USE_IMMERSIVE_DARK_MODE_BEFORE_20H1: u32 = 19;
    pub const BORDER_COLOR: u32 = 34;
    pub const CAPTION_COLOR: u32 = 35;
    pub const TEXT_COLOR: u32 = 36;

    /// The caption is the page's canvas, its text the page's main text, the border the cards' line.
    pub const CAPTION_RGB: u32 = 0x090A0C;
    pub const TEXT_RGB: u32 = 0xF3F5F6;
    pub const BORDER_RGB: u32 = 0x2C3036;

    /// `0xRRGGBB` as a Win32 `COLORREF` (`0x00BBGGRR`).
    pub const fn colorref(rgb: u32) -> u32 {
        ((rgb & 0xFF) << 16) | (rgb & 0xFF00) | ((rgb >> 16) & 0xFF)
    }

    /// What was asked of the window manager, in order: the attribute and its value. The switch of
    /// Windows 10 before 20H1 is asked only when the current one was refused.
    pub fn plan(dark_mode_refused: bool) -> Vec<(u32, u32)> {
        let mut steps = vec![(USE_IMMERSIVE_DARK_MODE, 1)];
        if dark_mode_refused {
            steps.push((USE_IMMERSIVE_DARK_MODE_BEFORE_20H1, 1));
        }
        steps.extend([
            (BORDER_COLOR, colorref(BORDER_RGB)),
            (CAPTION_COLOR, colorref(CAPTION_RGB)),
            (TEXT_COLOR, colorref(TEXT_RGB)),
        ]);
        steps
    }

    fn set(hwnd: HWND, attribute: u32, value: u32) -> bool {
        // SAFETY: `value` lives for the call and its size is the one passed; a window handle the
        // system does not know is answered with an error, never with undefined behaviour.
        let answer = unsafe {
            DwmSetWindowAttribute(
                hwnd,
                attribute,
                (&value as *const u32).cast(),
                core::mem::size_of::<u32>() as u32,
            )
        };
        answer >= 0
    }

    /// Makes the title bar of `hwnd` dark. Returns whether the dark switch itself was taken (the
    /// colours of step 3 are refused on Windows 10, which is not a failure).
    pub fn darken(hwnd: isize) -> bool {
        let hwnd = hwnd as HWND;
        let taken = set(hwnd, USE_IMMERSIVE_DARK_MODE, 1);
        let mut dark = taken;
        for (attribute, value) in plan(!taken).into_iter().skip(1) {
            let ok = set(hwnd, attribute, value);
            if attribute == USE_IMMERSIVE_DARK_MODE_BEFORE_20H1 {
                dark = ok;
            }
        }
        dark
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn a_colour_is_passed_as_a_colorref() {
            assert_eq!(colorref(0x090A0C), 0x000C0A09);
            assert_eq!(colorref(0xF3F5F6), 0x00F6F5F3);
            assert_eq!(colorref(0xFF0000), 0x000000FF, "red is the low byte");
            assert_eq!(colorref(0x0000FF), 0x00FF0000, "blue is the third byte");
        }

        /// The dark switch is asked first under its current number; its first number (Windows 10
        /// before 20H1) only when that was refused; the desk's own colours always follow.
        #[test]
        fn the_dark_switch_falls_back_to_its_first_number() {
            let now = plan(false);
            assert_eq!(now[0], (20, 1));
            assert!(now.iter().all(|(attribute, _)| *attribute != 19));
            let old = plan(true);
            assert_eq!(&old[..2], &[(20, 1), (19, 1)]);
            for steps in [now, old] {
                let colours: Vec<_> = steps.iter().filter(|(a, _)| *a >= 34).copied().collect();
                assert_eq!(
                    colours,
                    vec![(34, 0x0036302C), (35, 0x000C0A09), (36, 0x00F6F5F3)],
                    "border, caption and text in the desk's colours"
                );
            }
        }

        /// A handle that is no window is refused, not a crash: the page still opens.
        #[test]
        fn a_window_that_is_gone_is_refused_quietly() {
            assert!(!darken(0));
        }
    }
}

/// The dark title bar, where the system has one to darken (see [`title_bar`]).
fn darken_title_bar(window: &Window) {
    #[cfg(windows)]
    {
        use tao::platform::windows::WindowExtWindows;
        if !title_bar::darken(window.hwnd()) {
            tracing::debug!("this Windows build has no dark title bar: the system's own is kept");
        }
    }
    #[cfg(not(windows))]
    let _ = window;
}

enum UserEvent {
    Desk(ShellCommand),
    PopOut {
        url: String,
        size: Option<(f64, f64)>,
    },
    External(String),
    /// the page of this window asks for the window to be closed (a pop-out whose panel was put back)
    Close(WindowId),
    Title(WindowId, String),
    Menu(MenuEvent),
    Tray(TrayIconEvent),
}

/// Runs the desk (`serve`, on a thread of its own) and shows it in a window until it stops. What
/// `serve` returns is the result.
pub fn serve_in_window<F>(settings: WindowSection, data_dir: PathBuf, serve: F) -> Result<()>
where
    F: FnOnce(ShellLink) -> Result<()> + Send,
{
    let mut event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();
    let desk_proxy = Mutex::new(proxy.clone());
    let link: ShellLink = Arc::new(move |command| {
        let proxy = desk_proxy.lock().unwrap_or_else(PoisonError::into_inner);
        let _ = proxy.send_event(UserEvent::Desk(command));
    });
    {
        let menu_proxy = Mutex::new(proxy.clone());
        MenuEvent::set_event_handler(Some(Arc::new(move |event| {
            let proxy = menu_proxy.lock().unwrap_or_else(PoisonError::into_inner);
            let _ = proxy.send_event(UserEvent::Menu(event));
        })));
        let tray_proxy = Mutex::new(proxy.clone());
        TrayIconEvent::set_event_handler(Some(move |event| {
            let proxy = tray_proxy.lock().unwrap_or_else(PoisonError::into_inner);
            let _ = proxy.send_event(UserEvent::Tray(event));
        }));
    }
    std::thread::scope(|scope| {
        let desk_link = link.clone();
        let window_gone = Arc::new(AtomicBool::new(false));
        let gone = window_gone.clone();
        let desk = scope.spawn(move || {
            let result = serve(desk_link.clone());
            desk_link(ShellCommand::Stopped);
            end_if_the_window_stays(gone, i32::from(result.is_err()));
            result
        });
        let mut shell = Shell::new(settings, data_dir, proxy);
        event_loop.run_return(|event, target, flow| shell.on_event(event, target, flow));
        drop(shell);
        window_gone.store(true, Ordering::SeqCst);
        desk.join()
            .unwrap_or_else(|_| Err(anyhow!("the desk stopped with a panic: see kerf.log")))
    })
}

/// The desk has stopped and everything is written: its window goes within a second. One that does
/// not (a WebView2 that hangs, no desktop to draw on) would keep the process and its lock of the
/// data folder, and the next start would find the desk taken: the process ends without it. With the
/// window gone it goes on: a desk that did not start says why in a box, for as long as it is read.
fn end_if_the_window_stays(gone: Arc<AtomicBool>, code: i32) {
    std::thread::spawn(move || {
        if !still_there_after(&gone, WINDOW_GOES_WITHIN) {
            return;
        }
        tracing::warn!(
            "the window is still there {} s after KERF stopped: the process ends without it",
            WINDOW_GOES_WITHIN.as_secs()
        );
        std::process::exit(code);
    });
}

fn still_there_after(gone: &AtomicBool, wait: Duration) -> bool {
    std::thread::sleep(wait);
    !gone.load(Ordering::SeqCst)
}

struct Page {
    window: Window,
    // dropped before its window
    _webview: WebView,
    /// what the window is remembered under ([`places`]): its own name and its panel's; `None`: it
    /// has no place of its own
    key: Option<(String, String)>,
}

struct TrayMenu {
    show: MenuItem,
    browser: MenuItem,
    cancel: MenuItem,
    quit: MenuItem,
}

struct Shell {
    settings: WindowSection,
    proxy: EventLoopProxy<UserEvent>,
    context: WebContext,
    /// the desk's signed-in page and its address (`127.0.0.1:<port>`)
    url: Option<String>,
    addr: String,
    control: Option<DeskControl>,
    main: Option<Page>,
    pop_outs: HashMap<WindowId, Page>,
    tray: Option<(TrayIcon, TrayMenu)>,
    told_about_tray: bool,
    notifier: Notifier,
    /// where each window was left
    places: places::Places,
    places_written: Instant,
}

impl Shell {
    fn new(settings: WindowSection, data_dir: PathBuf, proxy: EventLoopProxy<UserEvent>) -> Self {
        let notifier = Notifier::new(&data_dir);
        let places = places::Places::load(&data_dir);
        Shell {
            settings,
            proxy,
            context: WebContext::new(Some(data_dir)),
            url: None,
            addr: String::new(),
            control: None,
            main: None,
            pop_outs: HashMap::new(),
            tray: None,
            told_about_tray: false,
            notifier,
            places,
            places_written: Instant::now(),
        }
    }

    fn on_event(
        &mut self,
        event: Event<'_, UserEvent>,
        target: &EventLoopWindowTarget<UserEvent>,
        flow: &mut ControlFlow,
    ) {
        *flow = ControlFlow::Wait;
        match event {
            Event::NewEvents(StartCause::Init) => {
                #[cfg(target_os = "macos")]
                edit_menu();
                self.tray = make_tray();
            }
            Event::UserEvent(UserEvent::Desk(command)) => match command {
                ShellCommand::Ready { url, control } => {
                    self.addr = url
                        .strip_prefix("http://")
                        .and_then(|rest| rest.split(['/', '?']).next())
                        .unwrap_or_default()
                        .to_string();
                    self.url = Some(url.clone());
                    self.control = Some(control);
                    self.open_main(target, &url);
                }
                ShellCommand::Show => self.show_main(),
                ShellCommand::Notify(toast) => self.notifier.show(&toast),
                ShellCommand::NotifyProbe => self.notifier.probe(),
                ShellCommand::Stopped => {
                    self.places.save();
                    *flow = ControlFlow::Exit;
                }
            },
            Event::UserEvent(UserEvent::PopOut { url, size }) => {
                self.open_pop_out(target, &url, size)
            }
            Event::UserEvent(UserEvent::External(url)) => crate::app::open_in_browser(&url),
            // a pop-out only: the desk's own window is closed by its cross, the tray or QUIT ENGINE
            Event::UserEvent(UserEvent::Close(id)) => {
                if self.pop_outs.contains_key(&id) {
                    self.on_close(id);
                }
            }
            Event::UserEvent(UserEvent::Title(id, title)) => {
                let title = if title.trim().is_empty() {
                    "KERF".to_string()
                } else {
                    title
                };
                if let Some(page) = self.page(id) {
                    page.window.set_title(&title);
                }
            }
            Event::UserEvent(UserEvent::Menu(event)) => self.on_menu(&event),
            Event::UserEvent(UserEvent::Tray(TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            })) => self.show_main(),
            Event::UserEvent(UserEvent::Tray(_)) => {}
            Event::WindowEvent {
                window_id,
                event: WindowEvent::CloseRequested,
                ..
            } => self.on_close(window_id),
            Event::WindowEvent {
                window_id,
                event: WindowEvent::Moved(_) | WindowEvent::Resized(_),
                ..
            } => self.remember(window_id, false),
            _ => {}
        }
    }

    fn page(&self, id: WindowId) -> Option<&Page> {
        match &self.main {
            Some(page) if page.window.id() == id => Some(page),
            _ => self.pop_outs.get(&id),
        }
    }

    fn open_main(&mut self, target: &EventLoopWindowTarget<UserEvent>, url: &str) {
        // where it was left: the monitor, the corner, the size; a first start is maximised on the
        // main monitor, as it always was
        let screens = screens_of(target);
        let kept = self.places.get(MAIN_KEY);
        let place = self.places.usable(MAIN_KEY, &screens);
        let (w, h) = kept.map_or(MAIN_SIZE, |p| (p.w.max(1024.0), p.h.max(640.0)));
        let mut builder = WindowBuilder::new()
            .with_title("KERF")
            .with_window_icon(window_icon())
            .with_min_inner_size(LogicalSize::new(1024.0, 640.0))
            .with_inner_size(LogicalSize::new(w, h))
            .with_maximized(kept.map_or(true, |p| p.maximized))
            .with_theme(Some(Theme::Dark))
            .with_background_color(CANVAS_RGBA);
        if let Some(place) = place {
            builder = builder.with_position(PhysicalPosition::new(place.x, place.y));
        }
        let window = builder.build(target);
        let page = window.map_err(|e| e.to_string()).and_then(|window| {
            self.page_in(
                window,
                url,
                Some((MAIN_KEY.to_string(), MAIN_KEY.to_string())),
            )
        });
        match page {
            Ok(page) => {
                set_shown(Shown::Native, None, self.notifier.ready());
                self.main = Some(page);
            }
            Err(error) => {
                // No webview (WebView2 Runtime missing or broken): the browser shows the desk, the
                // tray still stops it.
                let note = format!("the desk's window could not be opened ({error}); it is shown in the browser instead");
                tracing::warn!("{note}");
                set_shown(Shown::Browser, Some(note), false);
                crate::app::open_in_browser(url);
            }
        }
    }

    fn page_in(
        &mut self,
        window: Window,
        url: &str,
        key: Option<(String, String)>,
    ) -> std::result::Result<Page, String> {
        darken_title_bar(&window);
        let id = window.id();
        let (navigate, open, titles) = (self.proxy.clone(), self.proxy.clone(), self.proxy.clone());
        let ipc = self.proxy.clone();
        let (nav_addr, open_addr, ipc_addr) =
            (self.addr.clone(), self.addr.clone(), self.addr.clone());
        let builder = WebViewBuilder::new_with_web_context(&mut self.context)
            .with_url(url)
            .with_background_color(CANVAS_RGBA)
            .with_devtools(cfg!(debug_assertions))
            // the page's links: opened in the system browser, never by the webview
            .with_ipc_handler(move |request| {
                let from = request.uri().to_string();
                match page_message(&from, &ipc_addr, request.body()) {
                    Ok(PageMessage::OpenExternal(link)) => {
                        let _ = ipc.send_event(UserEvent::External(link));
                    }
                    Ok(PageMessage::CloseWindow) => {
                        let _ = ipc.send_event(UserEvent::Close(id));
                    }
                    Err(refused) => {
                        tracing::warn!("the desk's window ignored a message: {refused}")
                    }
                }
            })
            // camera, microphone, location, notifications, clipboard reading...: the desk asks for
            // none of them, and its window grants none (notifications come from the window itself)
            .with_permission_handler(|_| PermissionResponse::Deny)
            .with_navigation_handler(move |to| {
                if is_desk_url(&to, &nav_addr) {
                    return true;
                }
                if let Some(link) = external_link(&to) {
                    let _ = navigate.send_event(UserEvent::External(link));
                } else {
                    tracing::warn!(
                        "the desk's window refused to leave for {}",
                        to.chars().take(120).collect::<String>()
                    );
                }
                false
            })
            .with_new_window_req_handler(move |to, features| {
                if is_desk_url(&to, &open_addr) {
                    let size = features.size.map(|s| (s.width, s.height));
                    let _ = open.send_event(UserEvent::PopOut { url: to, size });
                } else if let Some(link) = external_link(&to) {
                    let _ = open.send_event(UserEvent::External(link));
                }
                NewWindowResponse::Deny
            })
            .with_document_title_changed_handler(move |title| {
                let _ = titles.send_event(UserEvent::Title(id, title));
            });
        #[cfg(windows)]
        let builder = {
            use wry::WebViewBuilderExtWindows;
            builder
                .with_additional_browser_args(BROWSER_ARGS)
                .with_browser_accelerator_keys(false)
        };
        let webview = builder.build(&window).map_err(|e| e.to_string())?;
        Ok(Page {
            window,
            _webview: webview,
            key,
        })
    }

    fn open_pop_out(
        &mut self,
        target: &EventLoopWindowTarget<UserEvent>,
        url: &str,
        size: Option<(f64, f64)>,
    ) {
        let key = places::keys_of(url);
        // the panel is in a window already: that window comes forward, a second one is not made
        // (a browser does the same for a window of the same name)
        if let Some(open) = key.as_ref().and_then(|(own, _)| {
            self.pop_outs
                .values()
                .find(|page| page.key.as_ref().map(|(name, _)| name) == Some(own))
        }) {
            open.window.set_visible(true);
            open.window.set_minimized(false);
            open.window.set_focus();
            return;
        }
        // where it was left (its own place, else its panel's on another market); else the size the
        // page asked for, wherever the system puts it. A place none of the monitors holds any more
        // gives its size alone: the system puts the window on the main monitor
        let screens = screens_of(target);
        let kept = key
            .as_ref()
            .and_then(|(own, panel)| self.places.get(own).or_else(|| self.places.get(panel)));
        let taken: Vec<(i32, i32)> = self
            .pop_outs
            .values()
            .filter_map(|page| page.window.outer_position().ok())
            .map(|corner| (corner.x, corner.y))
            .collect();
        let place = key
            .as_ref()
            .and_then(|(own, panel)| {
                self.places
                    .usable(own, &screens)
                    .or_else(|| self.places.usable(panel, &screens))
            })
            .map(|place| places::clear_of(place, &taken))
            .filter(|place| place.on_a_screen(&screens));
        let (w, h) = kept.map(|p| (p.w, p.h)).unwrap_or_else(|| {
            size.filter(|(w, h)| *w >= 200.0 && *h >= 150.0)
                .unwrap_or(POP_OUT_SIZE)
        });
        let mut builder = WindowBuilder::new()
            .with_title("KERF")
            .with_window_icon(window_icon())
            .with_min_inner_size(LogicalSize::new(320.0, 240.0))
            .with_inner_size(LogicalSize::new(w, h))
            .with_theme(Some(Theme::Dark))
            .with_background_color(CANVAS_RGBA);
        if let Some(place) = place {
            builder = builder
                .with_position(PhysicalPosition::new(place.x, place.y))
                .with_maximized(place.maximized);
        }
        match builder
            .build(target)
            .map_err(|e| e.to_string())
            .and_then(|window| self.page_in(window, url, key))
        {
            Ok(page) => {
                self.pop_outs.insert(page.window.id(), page);
            }
            Err(error) => tracing::warn!("a pop-out window could not be opened: {error}"),
        }
    }

    /// A window was moved or sized (or is closing: `now`): its place is remembered, and written
    /// at once when it closes, else at most every [`PLACES_EVERY`]. A minimised window has no
    /// place of its own; a maximised one keeps the corner and the size it had before, with the
    /// flag.
    fn remember(&mut self, id: WindowId, now: bool) {
        let Some(page) = self.page(id) else { return };
        let Some((key, panel)) = page.key.clone() else {
            return;
        };
        let window = &page.window;
        if !window.is_minimized() && window.is_visible() {
            let maximized = window.is_maximized();
            let here = window.outer_position().ok().map(|corner| {
                let size = window.inner_size().to_logical::<f64>(window.scale_factor());
                places::Place {
                    x: corner.x,
                    y: corner.y,
                    w: size.width,
                    h: size.height,
                    maximized,
                }
            });
            let monitor = window
                .current_monitor()
                .map(|monitor| (monitor.position().x, monitor.position().y));
            let size = if key == MAIN_KEY {
                MAIN_SIZE
            } else {
                POP_OUT_SIZE
            };
            let before = self.places.get(&key);
            let place = places::to_remember(maximized, before, here, monitor, size);
            if let Some(place) = place {
                self.places.set(&key, place);
                if panel != key {
                    self.places.set(&panel, place);
                }
            }
        }
        if self.places.dirty() && (now || self.places_written.elapsed() >= PLACES_EVERY) {
            self.places.save();
            self.places_written = Instant::now();
        }
    }

    fn show_main(&mut self) {
        match &self.main {
            Some(page) => {
                page.window.set_visible(true);
                page.window.set_minimized(false);
                page.window.set_focus();
            }
            None => {
                if let Some(url) = &self.url {
                    crate::app::open_in_browser(url);
                }
            }
        }
    }

    fn on_close(&mut self, id: WindowId) {
        self.remember(id, true);
        if self.pop_outs.remove(&id).is_some() {
            return;
        }
        let Some(main) = &self.main else { return };
        if main.window.id() != id {
            return;
        }
        main.window.set_visible(false);
        if self.settings.close_to_tray && self.tray.is_some() {
            if !self.told_about_tray {
                self.told_about_tray = true;
                self.notifier.show(&Toast {
                    title: toast_title("Still Running"),
                    body: "The desk works on in the tray. Quit KERF in the tray menu stops it."
                        .into(),
                });
            }
        } else if let Some(control) = &self.control {
            // the window was the desk: closing it is QUIT ENGINE
            (control.stop)();
        }
    }

    fn on_menu(&mut self, event: &MenuEvent) {
        let Some((_, items)) = &self.tray else { return };
        let id = event.id();
        if id == items.show.id() {
            self.show_main();
        } else if id == items.browser.id() {
            if let Some(url) = &self.url {
                crate::app::open_in_browser(url);
            }
        } else if id == items.cancel.id() {
            if let Some(control) = &self.control {
                (control.cancel_all)();
            }
        } else if id == items.quit.id() {
            if let Some(control) = &self.control {
                (control.stop)();
            }
        }
    }
}

/// The monitors of this start, as the places are checked against them.
fn screens_of(target: &EventLoopWindowTarget<UserEvent>) -> Vec<places::Screen> {
    target
        .available_monitors()
        .map(|monitor| {
            let (corner, size) = (monitor.position(), monitor.size());
            places::Screen {
                x: corner.x,
                y: corner.y,
                w: size.width,
                h: size.height,
            }
        })
        .collect()
}

fn window_icon() -> Option<Icon> {
    ico_rgba(ICON_ICO, 48).and_then(|rgba| Icon::from_rgba(rgba, 48, 48).ok())
}

fn make_tray() -> Option<(TrayIcon, TrayMenu)> {
    let items = TrayMenu {
        show: MenuItem::new("Show KERF", true, None),
        browser: MenuItem::new("Open in browser", true, None),
        cancel: MenuItem::new("Cancel all orders", true, None),
        quit: MenuItem::new("Quit KERF", true, None),
    };
    let menu = Menu::with_items(&[
        &items.show,
        &items.browser,
        &PredefinedMenuItem::separator(),
        &items.cancel,
        &PredefinedMenuItem::separator(),
        &items.quit,
    ])
    .map_err(|e| tracing::warn!("no tray menu: {e}"))
    .ok()?;
    let icon =
        ico_rgba(ICON_ICO, 32).and_then(|rgba| tray_icon::Icon::from_rgba(rgba, 32, 32).ok())?;
    let tray = TrayIconBuilder::new()
        .with_tooltip("KERF")
        .with_icon(icon)
        .with_menu(Box::new(menu))
        .with_menu_on_left_click(false)
        .build()
        .map_err(|e| tracing::warn!("no tray icon: {e}"))
        .ok()?;
    Some((tray, items))
}

/// macOS gives a window's text fields Cut / Copy / Paste only through the application's menu.
#[cfg(target_os = "macos")]
fn edit_menu() {
    use tray_icon::menu::Submenu;
    let edit = Submenu::with_items(
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(None),
            &PredefinedMenuItem::redo(None),
            &PredefinedMenuItem::separator(),
            &PredefinedMenuItem::cut(None),
            &PredefinedMenuItem::copy(None),
            &PredefinedMenuItem::paste(None),
            &PredefinedMenuItem::select_all(None),
        ],
    );
    let app = Submenu::with_items(
        "KERF",
        true,
        &[
            &PredefinedMenuItem::hide(None),
            &PredefinedMenuItem::quit(None),
        ],
    );
    if let (Ok(edit), Ok(app)) = (edit, app) {
        if let Ok(bar) = Menu::with_items(&[&app, &edit]) {
            bar.init_for_nsapp();
            // the bar has to outlive the application
            std::mem::forget(bar);
        }
    }
}

/// System notifications: Windows toasts under the desk's own application id, macOS notifications
/// through `osascript`. Which events reach it is the trader's choice (`window::NotifyMode`); with
/// that choice Off nothing is shown at all, the window's own notice included.
struct Notifier {
    /// the system knows the sender (its name and logo are registered): Windows shows no toast
    /// from an application id it does not know
    #[cfg(windows)]
    registered: bool,
    /// the KERF logo on disk, drawn in every toast (not only next to the sender's name)
    #[cfg(windows)]
    icon: Option<PathBuf>,
}

/// The application id of the desk: of its process (the taskbar, the title Windows gives its
/// notifications) and of its toasts. Registered in the current user's part of the registry with
/// the name and the logo: `HKCU\Software\Classes\AppUserModelId\KERF.ExecutionDesk`.
/// (Before v1.2.1 the toasts went out as `KERF.Desk` and the process had no id of its own. That
/// registration is left alone: a desk of the older version may still be running and would lose
/// its notifications with it.)
#[cfg(windows)]
pub const APP_ID: &str = "KERF.ExecutionDesk";

impl Notifier {
    fn new(data_dir: &std::path::Path) -> Self {
        #[cfg(windows)]
        {
            claim_app_id();
            let icon = write_icon(data_dir);
            let registered = register_app_id(icon.as_deref());
            Notifier { registered, icon }
        }
        #[cfg(not(windows))]
        {
            let _ = data_dir;
            Notifier {}
        }
    }

    /// Whether a notification can be shown at all (the choice of what to show is not asked here).
    fn ready(&self) -> bool {
        #[cfg(windows)]
        {
            self.registered
        }
        #[cfg(not(windows))]
        {
            true
        }
    }

    /// Shows `toast`, unless system notifications are switched off.
    fn show(&self, toast: &Toast) {
        if notify_mode() != NotifyMode::Off {
            self.show_now(toast);
        }
    }

    /// The one notification the trader asks for by hand (Setup's "Send a test notification"), to
    /// see what the desk's notifications look like: shown in every mode, it is their own click.
    fn probe(&self) {
        self.show_now(&Toast {
            title: toast_title("Test"),
            body: "This is what a KERF notification looks like. Choose Off, Critical Only or All in Setup, Workspace, or in Desk Health in the top bar.".into(),
        });
    }

    fn show_now(&self, toast: &Toast) {
        #[cfg(windows)]
        {
            if !self.registered {
                return;
            }
            let mut shown = tauri_winrt_notification::Toast::new(APP_ID)
                .title(&toast.title)
                .text1(&toast.body)
                .sound(None);
            if let Some(icon) = &self.icon {
                shown = shown.icon(icon, tauri_winrt_notification::IconCrop::Square, "KERF");
            }
            if let Err(error) = shown.show() {
                tracing::warn!("a notification could not be shown: {error}");
            }
        }
        #[cfg(target_os = "macos")]
        {
            let script = format!(
                "display notification {} with title {}",
                crate::window::applescript_text(&toast.body),
                crate::window::applescript_text(&toast.title)
            );
            if let Err(error) = std::process::Command::new("/usr/bin/osascript")
                .args(["-e", &script])
                .spawn()
            {
                tracing::warn!("a notification could not be shown: {error}");
            }
        }
    }
}

#[cfg(windows)]
fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Gives the desk's process its application id before any window exists. Without one Windows
/// names what the process shows after its executable (or, for what the webview raises, after
/// `msedgewebview2`); with it the taskbar entry, the toasts and the entry in the system's
/// notification settings are all the one sender called KERF.
#[cfg(windows)]
fn claim_app_id() {
    use windows_sys::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID;
    let id = wide(APP_ID);
    // SAFETY: `id` is a NUL-terminated UTF-16 buffer that outlives the call, which copies it.
    let result = unsafe { SetCurrentProcessExplicitAppUserModelID(id.as_ptr()) };
    if result < 0 {
        tracing::warn!(
            "the application id could not be set for this process (HRESULT {result:#x})"
        );
    }
}

/// The KERF logo as a file next to the webview's data: a toast and the sender's registration
/// name an image by its full path. `None` when it could not be written (toasts then go out
/// with the text alone).
#[cfg(windows)]
fn write_icon(data_dir: &std::path::Path) -> Option<PathBuf> {
    let icon = data_dir.join("kerf-icon.png");
    let png = crate::window::toast_icon_png()?;
    std::fs::create_dir_all(data_dir).ok()?;
    std::fs::write(&icon, png).ok()?;
    // an absolute path: Windows resolves a relative one against its own folder, and shows nothing
    Some(std::path::absolute(&icon).unwrap_or(icon))
}

/// Registers the toast sender's name and logo for this user. Windows shows a toast only from an
/// application id it knows, and lists the sender under this name in its notification settings.
#[cfg(windows)]
fn register_app_id(icon: Option<&std::path::Path>) -> bool {
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_SET_VALUE,
        REG_OPTION_NON_VOLATILE, REG_SZ,
    };
    let key = wide(&format!("Software\\Classes\\AppUserModelId\\{APP_ID}"));
    let mut handle: HKEY = std::ptr::null_mut();
    // SAFETY: the key name is a NUL-terminated UTF-16 buffer that outlives the call; `handle`
    // receives the opened key and is closed below.
    let opened = unsafe {
        RegCreateKeyExW(
            HKEY_CURRENT_USER,
            key.as_ptr(),
            0,
            std::ptr::null(),
            REG_OPTION_NON_VOLATILE,
            KEY_SET_VALUE,
            std::ptr::null(),
            &mut handle,
            std::ptr::null_mut(),
        )
    };
    if opened != 0 {
        tracing::warn!(
            "notifications are off: the application id could not be registered (error {opened})"
        );
        return false;
    }
    // the logo sits on the ink of its own tile (AARRGGBB), not on the system's accent
    let mut values = vec![
        ("DisplayName", "KERF".to_string()),
        ("IconBackgroundColor", "FF0B0D0F".to_string()),
    ];
    if let Some(icon) = icon {
        values.push(("IconUri", icon.display().to_string()));
    }
    let mut ok = true;
    for (name, value) in values {
        let (name, value) = (wide(name), wide(&value));
        // SAFETY: `handle` is the key opened above; name and value are NUL-terminated UTF-16
        // buffers, and the byte count covers the value with its terminator.
        let set = unsafe {
            RegSetValueExW(
                handle,
                name.as_ptr(),
                0,
                REG_SZ,
                value.as_ptr().cast(),
                (value.len() * 2) as u32,
            )
        };
        ok &= set == 0;
    }
    // SAFETY: closes the key opened above, once.
    unsafe {
        RegCloseKey(handle);
    }
    ok
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A window that hangs ends the process; one that has gone leaves it to whoever still reads the reason of a stop.
    #[test]
    fn only_a_window_that_stays_ends_the_process() {
        let gone = Arc::new(AtomicBool::new(false));
        assert!(still_there_after(&gone, Duration::from_millis(20)));
        let closing = gone.clone();
        let window = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(30));
            closing.store(true, Ordering::SeqCst);
        });
        assert!(!still_there_after(&gone, Duration::from_millis(500)));
        window.join().unwrap();
    }
}
