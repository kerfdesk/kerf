//! The WebView2 loader, in Rust: finds the WebView2 Runtime installed on this machine and asks it
//! for an environment.
//!
//! Microsoft's SDK does this in WebView2Loader, shipped as a static library and as a DLL. The
//! Runtime itself contains the code that creates the environment: `EmbeddedBrowserWebView.dll`
//! in `<runtime folder>\EBWebView\<arch>\`, export `CreateWebViewEnvironmentWithOptionsInternal`.
//! The loader's job is finding that folder and calling the export, which is what this module
//! does, so a program built with these bindings carries no part of the SDK.
//!
//! What is honored, as documented for `CreateCoreWebView2EnvironmentWithOptions`:
//! * `browserExecutableFolder`: a fixed-version runtime in that folder;
//! * otherwise the installed (Evergreen) runtime: the WebView2 Runtime, then Microsoft Edge Beta,
//!   Dev and Canary, or the reverse order with release channel preference 1; per machine before
//!   per user;
//! * the overrides `WEBVIEW2_BROWSER_EXECUTABLE_FOLDER`, `WEBVIEW2_USER_DATA_FOLDER`,
//!   `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` (appended to the options' arguments) and
//!   `WEBVIEW2_RELEASE_CHANNEL_PREFERENCE`, from the environment or else from group policy
//!   (`Software\Policies\Microsoft\Edge\WebView2\<setting>` in HKLM, then HKCU, a value named
//!   after the executable or `*`);
//! * no user data folder: `<executable folder>\<executable name>.WebView2`.

// The five functions keep the SDK's names: the generated bindings call them by those.
#![allow(non_snake_case)]

use std::ffi::{c_void, OsString};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};

use windows::Win32::Foundation::{
    ERROR_FILE_NOT_FOUND, E_INVALIDARG, E_OUTOFMEMORY, E_POINTER, S_OK,
};
use windows::Win32::System::Com::{CoTaskMemAlloc, CoTaskMemFree};
use windows::Win32::System::LibraryLoader::{
    GetModuleFileNameW, GetProcAddress, LoadLibraryExW, LOAD_WITH_ALTERED_SEARCH_PATH,
};
use windows::Win32::System::Registry::{
    RegGetValueW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD, RRF_RT_REG_SZ,
    RRF_SUBKEY_WOW6432KEY,
};
use windows_core::{Interface, HRESULT, HSTRING, PCWSTR, PWSTR};

use crate::Microsoft::Web::WebView2::Win32::ICoreWebView2EnvironmentOptions;

/// `CreateWebViewEnvironmentWithOptionsInternal` of `EmbeddedBrowserWebView.dll`.
type CreateInternal = unsafe extern "system" fn(
    check_running_instance: i32,
    runtime_type: i32,
    user_data_folder: PCWSTR,
    environment_options: *mut c_void,
    environment_created_handler: *mut c_void,
) -> HRESULT;

const CREATE_INTERNAL: &[u8] = b"CreateWebViewEnvironmentWithOptionsInternal\0";
const CLIENT_DLL: &str = "EmbeddedBrowserWebView.dll";

/// Which runtime the environment comes from, as the Runtime's entry point takes it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RuntimeKind {
    /// the Evergreen runtime (or an Edge channel) installed on the machine
    Installed = 0,
    /// a fixed-version runtime in a folder the application names
    Fixed = 1,
}

/// One installation of the runtime, as EdgeUpdate lists it, with its channel suffix (empty for
/// the WebView2 Runtime itself).
const CHANNELS: [(&str, &str); 4] = [
    ("{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}", ""),
    ("{2CD8A007-E189-409D-A2C8-9AF4EF3C72AA}", " beta"),
    ("{0D50BFEC-CD6A-4F9A-964C-C7416E3ACB10}", " dev"),
    ("{65C35B14-6C1D-4122-AC46-7148CC9D6497}", " canary"),
];

const CLIENT_STATE: &str = r"Software\Microsoft\EdgeUpdate\ClientState\";
const POLICIES: &str = r"Software\Policies\Microsoft\Edge\WebView2\";

#[derive(Debug, PartialEq, Eq)]
struct Runtime {
    /// `...\EBWebView\<arch>\EmbeddedBrowserWebView.dll`
    client_dll: PathBuf,
    /// the version as the SDK reports it: `158.0.4370.45`, `159.0.4400.2 beta`
    version: String,
    kind: RuntimeKind,
}

pub unsafe fn CreateCoreWebView2Environment(environment_created_handler: *mut c_void) -> HRESULT {
    unsafe {
        CreateCoreWebView2EnvironmentWithOptions(
            PCWSTR::null(),
            PCWSTR::null(),
            std::ptr::null_mut(),
            environment_created_handler,
        )
    }
}

pub unsafe fn CreateCoreWebView2EnvironmentWithOptions(
    browser_executable_folder: PCWSTR,
    user_data_folder: PCWSTR,
    environment_options: *mut c_void,
    environment_created_handler: *mut c_void,
) -> HRESULT {
    if environment_created_handler.is_null() {
        return E_POINTER;
    }
    let folder = unsafe { text_of(browser_executable_folder) };
    let Some(runtime) = find_runtime(folder.as_deref()) else {
        return not_found();
    };
    let user_data = override_of("WEBVIEW2_USER_DATA_FOLDER", "UserDataFolder")
        .or_else(|| unsafe { text_of(user_data_folder) })
        .unwrap_or_else(default_user_data_folder);
    if let Some(extra) = override_of(
        "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
        "AdditionalBrowserArguments",
    ) {
        let appended = unsafe { append_browser_arguments(environment_options, &extra) };
        if let Err(error) = appended {
            return error.code();
        }
    }
    let wide: Vec<u16> = std::ffi::OsStr::new(runtime.client_dll.as_os_str())
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    // SAFETY: `wide` is a NUL-terminated path that outlives the call. The library stays loaded
    // for the life of the process, as with Microsoft's loader: the environment and every webview
    // created from it run code of this module.
    let module =
        match unsafe { LoadLibraryExW(PCWSTR(wide.as_ptr()), None, LOAD_WITH_ALTERED_SEARCH_PATH) }
        {
            Ok(module) => module,
            Err(error) => return error.code(),
        };
    // SAFETY: the name is a NUL-terminated ASCII string; the export has the signature of
    // `CreateInternal`, which every runtime since the first release keeps (loaders built into
    // older applications call it on today's runtimes).
    let Some(entry) =
        (unsafe { GetProcAddress(module, windows_core::PCSTR(CREATE_INTERNAL.as_ptr())) })
    else {
        return not_found();
    };
    let create: CreateInternal = unsafe { std::mem::transmute(entry) };
    let user_data = HSTRING::from(user_data.as_os_str());
    // SAFETY: the options and the handler are the caller's COM pointers, passed on as they are;
    // the user data folder is a NUL-terminated string alive until the call returns (the runtime
    // copies it).
    unsafe {
        create(
            1,
            runtime.kind as i32,
            PCWSTR(user_data.as_ptr()),
            environment_options,
            environment_created_handler,
        )
    }
}

pub unsafe fn GetAvailableCoreWebView2BrowserVersionString(
    browser_executable_folder: PCWSTR,
    version_info: *mut PWSTR,
) -> HRESULT {
    unsafe {
        GetAvailableCoreWebView2BrowserVersionStringWithOptions(
            browser_executable_folder,
            std::ptr::null_mut(),
            version_info,
        )
    }
}

pub unsafe fn GetAvailableCoreWebView2BrowserVersionStringWithOptions(
    browser_executable_folder: PCWSTR,
    _environment_options: *mut c_void,
    version_info: *mut PWSTR,
) -> HRESULT {
    if version_info.is_null() {
        return E_POINTER;
    }
    let folder = unsafe { text_of(browser_executable_folder) };
    let Some(runtime) = find_runtime(folder.as_deref()) else {
        unsafe { *version_info = PWSTR::null() };
        return not_found();
    };
    let wide: Vec<u16> = runtime
        .version
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    // SAFETY: the caller frees the string with CoTaskMemFree, as the API documents; the buffer
    // holds `wide` exactly.
    unsafe {
        let buffer = CoTaskMemAlloc(wide.len() * 2).cast::<u16>();
        if buffer.is_null() {
            *version_info = PWSTR::null();
            return E_OUTOFMEMORY;
        }
        std::ptr::copy_nonoverlapping(wide.as_ptr(), buffer, wide.len());
        *version_info = PWSTR(buffer);
    }
    S_OK
}

pub unsafe fn CompareBrowserVersions(
    version1: PCWSTR,
    version2: PCWSTR,
    result: *mut i32,
) -> HRESULT {
    if result.is_null() {
        return E_POINTER;
    }
    let (Some(a), Some(b)) = (unsafe { text_of(version1) }, unsafe { text_of(version2) }) else {
        return E_INVALIDARG;
    };
    let (Some(a), Some(b)) = (
        version_numbers(&a.to_string_lossy()),
        version_numbers(&b.to_string_lossy()),
    ) else {
        return E_INVALIDARG;
    };
    unsafe { *result = a.cmp(&b) as i32 };
    S_OK
}

fn not_found() -> HRESULT {
    HRESULT::from_win32(ERROR_FILE_NOT_FOUND.0)
}

/// `86.0.616.0` (a channel suffix after a space is ignored) as four numbers; missing parts are 0.
fn version_numbers(text: &str) -> Option<[u32; 4]> {
    let numbers = text.split_whitespace().next()?;
    let mut parts = [0u32; 4];
    for (i, part) in numbers.split('.').enumerate() {
        *parts.get_mut(i)? = part.parse().ok()?;
    }
    Some(parts)
}

/// The text of a wide string the caller passed; `None` for a null or empty one.
unsafe fn text_of(text: PCWSTR) -> Option<OsString> {
    if text.is_null() {
        return None;
    }
    let wide = unsafe { text.as_wide() };
    (!wide.is_empty()).then(|| OsString::from_wide(wide))
}

/// The architecture folder of the runtime's binaries for this build.
fn arch_folder() -> &'static str {
    if cfg!(target_arch = "aarch64") {
        "arm64"
    } else if cfg!(target_arch = "x86") {
        "x86"
    } else {
        "x64"
    }
}

fn client_dll_in(runtime_folder: &Path) -> PathBuf {
    runtime_folder
        .join("EBWebView")
        .join(arch_folder())
        .join(CLIENT_DLL)
}

/// The runtime to use: the folder given (or overridden) when there is one, else the installed one.
fn find_runtime(browser_executable_folder: Option<&std::ffi::OsStr>) -> Option<Runtime> {
    let fixed = override_of(
        "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER",
        "BrowserExecutableFolder",
    )
    .or_else(|| browser_executable_folder.map(OsString::from));
    if let Some(folder) = fixed {
        let folder = PathBuf::from(folder);
        let client_dll = client_dll_in(&folder);
        if !client_dll.is_file() {
            return None;
        }
        let version = folder
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
            .filter(|name| version_numbers(name).is_some())
            .unwrap_or_default();
        return Some(Runtime {
            client_dll,
            version,
            kind: RuntimeKind::Fixed,
        });
    }
    let canary_first = override_of(
        "WEBVIEW2_RELEASE_CHANNEL_PREFERENCE",
        "ReleaseChannelPreference",
    )
    .is_some_and(|value| value.to_string_lossy().trim() == "1");
    installed_runtime(canary_first, |root, channel| {
        let key = format!("{CLIENT_STATE}{channel}");
        read_string(root, &key, "EBWebView").map(PathBuf::from)
    })
}

/// The first installed runtime in channel order, per machine before per user; `folder_of` reads
/// the `EBWebView` value of a channel's EdgeUpdate state (the runtime's version folder).
fn installed_runtime(
    canary_first: bool,
    folder_of: impl Fn(HKEY, &str) -> Option<PathBuf>,
) -> Option<Runtime> {
    let mut order: Vec<&(&str, &str)> = CHANNELS.iter().collect();
    if canary_first {
        order.reverse();
    }
    order.into_iter().find_map(|(channel, suffix)| {
        [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER]
            .into_iter()
            .find_map(|root| {
                let folder = folder_of(root, channel)?;
                let client_dll = client_dll_in(&folder);
                let number = folder.file_name()?.to_string_lossy().to_string();
                (version_numbers(&number).is_some() && client_dll.is_file()).then(|| Runtime {
                    client_dll,
                    version: format!("{number}{suffix}"),
                    kind: RuntimeKind::Installed,
                })
            })
    })
}

/// An override: the environment variable, else the group policy `setting` for this executable
/// (HKLM before HKCU, the executable's file name before `*`). An empty value is no override.
fn override_of(variable: &str, setting: &str) -> Option<OsString> {
    if let Some(value) = std::env::var_os(variable).filter(|value| !value.is_empty()) {
        return Some(value);
    }
    let key = format!("{POLICIES}{setting}");
    let exe = executable().and_then(|path| {
        path.file_name()
            .map(|name| name.to_string_lossy().to_string())
    });
    let names: Vec<String> = exe.into_iter().chain(["*".to_string()]).collect();
    [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER]
        .into_iter()
        .find_map(|root| {
            names.iter().find_map(|name| {
                if setting == "ReleaseChannelPreference" {
                    read_dword(root, &key, name).map(|value| OsString::from(value.to_string()))
                } else {
                    read_string(root, &key, name).map(OsString::from)
                }
            })
        })
        .filter(|value| !value.is_empty())
}

fn executable() -> Option<PathBuf> {
    let mut buffer = vec![0u16; 1024];
    loop {
        // SAFETY: the buffer is writable for its whole length.
        let len = unsafe { GetModuleFileNameW(None, &mut buffer) } as usize;
        if len == 0 {
            return None;
        }
        if len < buffer.len() {
            return Some(PathBuf::from(OsString::from_wide(&buffer[..len])));
        }
        if buffer.len() >= 32 * 1024 {
            return None;
        }
        buffer.resize(buffer.len() * 2, 0);
    }
}

/// `<executable folder>\<executable name>.WebView2`, the documented default.
fn default_user_data_folder() -> OsString {
    let exe = executable().unwrap_or_else(|| PathBuf::from("webview2"));
    let name = exe
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| "webview2".into());
    exe.with_file_name(format!("{name}.WebView2"))
        .into_os_string()
}

/// Appends `extra` to the arguments the options carry (the documented behavior of the override).
unsafe fn append_browser_arguments(
    environment_options: *mut c_void,
    extra: &OsString,
) -> windows_core::Result<()> {
    let Some(options) =
        (unsafe { ICoreWebView2EnvironmentOptions::from_raw_borrowed(&environment_options) })
    else {
        // no options object to carry them: the arguments cannot be passed on
        return Ok(());
    };
    let mut current = PWSTR::null();
    unsafe { options.AdditionalBrowserArguments(&mut current)? };
    let mut arguments = if current.is_null() {
        String::new()
    } else {
        // SAFETY: the options returned a NUL-terminated string the caller frees.
        let text = unsafe { current.to_string() }.unwrap_or_default();
        unsafe { CoTaskMemFree(Some(current.0 as *const c_void)) };
        text
    };
    let extra = extra.to_string_lossy();
    if !arguments.is_empty() {
        arguments.push(' ');
    }
    arguments.push_str(extra.trim());
    unsafe { options.SetAdditionalBrowserArguments(&HSTRING::from(arguments)) }
}

fn wide_z(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

fn read_string(root: HKEY, key: &str, value: &str) -> Option<String> {
    let (key, value) = (wide_z(key), wide_z(value));
    let mut bytes = 0u32;
    // SAFETY: key and value are NUL-terminated; the first call only asks for the size.
    let sized = unsafe {
        RegGetValueW(
            root,
            PCWSTR(key.as_ptr()),
            PCWSTR(value.as_ptr()),
            RRF_RT_REG_SZ | RRF_SUBKEY_WOW6432KEY,
            None,
            None,
            Some(&mut bytes),
        )
    };
    if sized.is_err() || bytes < 2 {
        return None;
    }
    let mut buffer = vec![0u16; bytes as usize / 2 + 1];
    let mut size = (buffer.len() * 2) as u32;
    // SAFETY: the buffer holds `size` bytes; RegGetValueW terminates the string it writes.
    let read = unsafe {
        RegGetValueW(
            root,
            PCWSTR(key.as_ptr()),
            PCWSTR(value.as_ptr()),
            RRF_RT_REG_SZ | RRF_SUBKEY_WOW6432KEY,
            None,
            Some(buffer.as_mut_ptr().cast()),
            Some(&mut size),
        )
    };
    if read.is_err() {
        return None;
    }
    let len = buffer
        .iter()
        .position(|&unit| unit == 0)
        .unwrap_or(buffer.len());
    Some(String::from_utf16_lossy(&buffer[..len]))
}

fn read_dword(root: HKEY, key: &str, value: &str) -> Option<u32> {
    let (key, value) = (wide_z(key), wide_z(value));
    let mut data = 0u32;
    let mut size = 4u32;
    // SAFETY: key and value are NUL-terminated; `data` holds the four bytes asked for.
    let read = unsafe {
        RegGetValueW(
            root,
            PCWSTR(key.as_ptr()),
            PCWSTR(value.as_ptr()),
            RRF_RT_REG_DWORD,
            None,
            Some((&mut data as *mut u32).cast()),
            Some(&mut size),
        )
    };
    read.is_ok().then_some(data)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_compare_by_number_and_ignore_the_channel() {
        assert_eq!(version_numbers("158.0.4370.45"), Some([158, 0, 4370, 45]));
        assert_eq!(
            version_numbers("159.0.4400.2 beta"),
            Some([159, 0, 4400, 2])
        );
        assert_eq!(version_numbers("1.0"), Some([1, 0, 0, 0]));
        assert!(version_numbers("158.0.x").is_none());
        assert!(version_numbers("1.2.3.4.5").is_none());
        assert!(version_numbers("").is_none());
        assert!(version_numbers("158.0.4370.45") > version_numbers("99.0.1150.30"));
    }

    #[test]
    fn the_installed_runtime_is_found_in_channel_order() {
        let dir = std::env::temp_dir().join(format!("wv2-loader-test-{}", std::process::id()));
        let stable = dir.join("158.0.4370.45");
        let canary = dir.join("160.0.4500.1");
        for folder in [&stable, &canary] {
            let dll = client_dll_in(folder);
            std::fs::create_dir_all(dll.parent().unwrap()).unwrap();
            std::fs::write(&dll, b"").unwrap();
        }
        let listed = |root: HKEY, channel: &str| -> Option<PathBuf> {
            match channel {
                "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" if root == HKEY_CURRENT_USER => {
                    Some(stable.clone())
                }
                "{65C35B14-6C1D-4122-AC46-7148CC9D6497}" if root == HKEY_LOCAL_MACHINE => {
                    Some(canary.clone())
                }
                // a channel whose folder is gone is skipped
                "{2CD8A007-E189-409D-A2C8-9AF4EF3C72AA}" => Some(dir.join("159.0.1.1")),
                _ => None,
            }
        };
        let found = installed_runtime(false, listed).unwrap();
        assert_eq!(found.version, "158.0.4370.45");
        assert_eq!(found.client_dll, client_dll_in(&stable));
        assert_eq!(found.kind, RuntimeKind::Installed);
        let found = installed_runtime(true, listed).unwrap();
        assert_eq!(found.version, "160.0.4500.1 canary");
        assert!(installed_runtime(false, |_, _| None).is_none());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_fixed_runtime_comes_from_its_folder() {
        let dir = std::env::temp_dir().join(format!("wv2-fixed-test-{}", std::process::id()));
        let folder = dir.join("131.0.2903.70");
        assert!(find_runtime(Some(folder.as_os_str())).is_none());
        let dll = client_dll_in(&folder);
        std::fs::create_dir_all(dll.parent().unwrap()).unwrap();
        std::fs::write(&dll, b"").unwrap();
        let found = find_runtime(Some(folder.as_os_str())).unwrap();
        assert_eq!(found.kind, RuntimeKind::Fixed);
        assert_eq!(found.version, "131.0.2903.70");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_default_user_data_folder_sits_beside_the_executable() {
        let folder = PathBuf::from(default_user_data_folder());
        let exe = executable().unwrap();
        assert_eq!(folder.parent(), exe.parent());
        assert!(folder.to_string_lossy().ends_with(".exe.WebView2"));
    }
}
