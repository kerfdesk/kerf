// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Build script. Writes a placeholder `ui/dist/index.html` when the web UI has not been built yet,
//! so the crate still compiles, and packs `ui/dist` gzip-compressed for the binary (see
//! `embed_ui`). On Windows it also turns `assets/kerf.ico` and the version info
//! into a `.res` file for the linker (link.exe and LLD both accept one, so no rc.exe or windres).

use std::io::Write;
use std::path::{Path, PathBuf};

fn main() {
    ensure_ui_placeholder();
    embed_ui();
    native_window();
    println!("cargo:rerun-if-changed=assets/kerf.ico");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        let ico = std::fs::read(crate_dir().join("assets/kerf.ico")).expect("read assets/kerf.ico");
        let out = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR")).join("kerf.res");
        std::fs::write(&out, resource_file(&ico)).expect("write kerf.res");
        println!("cargo:rustc-link-arg-bins={}", out.display());
    }
}

/// `cfg(kerf_shell)`: the desk's own window (wry, tao, tray-icon), with the `native-window`
/// feature on Windows (WebView2, found at run time by the loader in vendor/webview2-com-sys) and
/// macOS (the system's WebKit). Linux builds show the desk in the browser (no GTK/WebKit
/// dependency, so the binary runs on a server as well).
fn native_window() {
    println!("cargo::rustc-check-cfg=cfg(kerf_shell)");
    let os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let feature = std::env::var_os("CARGO_FEATURE_NATIVE_WINDOW").is_some();
    if feature && (os == "macos" || os == "windows") {
        println!("cargo::rustc-cfg=kerf_shell");
    }
}

/// The folder of the crate that is being built, asked for when this script runs. `env!` would write it into the script when the script
/// itself is compiled: with one target folder for two checkouts the second build takes the ready script, and packed the page of the first.
fn crate_dir() -> PathBuf {
    PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"))
}

fn ensure_ui_placeholder() {
    let dist = crate_dir().join("../../ui/dist");
    let index = dist.join("index.html");
    if !index.exists() {
        std::fs::create_dir_all(&dist).expect("create ui/dist");
        std::fs::write(
            &index,
            "<!doctype html><meta charset=utf-8><title>KERF</title>\
             <body style=\"background:#090a0c;color:#d4d8dc;font:14px ui-monospace,monospace;padding:40px\">\
             <h2>UI is not built yet</h2><p>Run <code>npm install &amp;&amp; npm run build</code> in <code>ui/</code>, \
             then rebuild the binary.</p></body>",
        )
        .expect("write placeholder index.html");
    }
    println!("cargo:rerun-if-changed=../../ui/dist");
}

/// Every file of `ui/dist`, gzip-compressed at the best level, listed in `$OUT_DIR/ui_assets.rs`
/// as `(path, bytes)`. The bundle is text and shrinks to about a quarter: the binary carries the
/// compressed bytes, and the desk sends them as they are to a browser that accepts gzip (all do).
fn embed_ui() {
    let dist = crate_dir().join("../../ui/dist");
    let out = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR")).join("ui");
    let _ = std::fs::remove_dir_all(&out);
    std::fs::create_dir_all(&out).expect("create the folder of the packed UI");
    let mut files = Vec::new();
    collect(&dist, "", &mut files);
    files.sort();
    let mut table = String::from("pub(crate) static FILES: &[(&str, &[u8])] = &[\n");
    for (i, (path, source)) in files.iter().enumerate() {
        let bytes = std::fs::read(source).expect("read a file of ui/dist");
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
        gz.write_all(&bytes).expect("compress a file of ui/dist");
        let packed = out.join(format!("{i}.gz"));
        std::fs::write(&packed, gz.finish().expect("compress a file of ui/dist"))
            .expect("write a packed file of ui/dist");
        table.push_str(&format!(
            "    ({path:?}, include_bytes!({:?})),\n",
            packed.display().to_string()
        ));
    }
    table.push_str("];\n");
    std::fs::write(out.with_file_name("ui_assets.rs"), table).expect("write ui_assets.rs");
}

/// The files under `dir` as (path relative to ui/dist with `/`, path on disk). Source maps and
/// the litter of file managers are not part of the UI and stay out of the binary.
fn collect(dir: &Path, prefix: &str, files: &mut Vec<(String, PathBuf)>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let path = format!("{prefix}{name}");
        match entry.file_type() {
            Ok(kind) if kind.is_dir() => collect(&entry.path(), &format!("{path}/"), files),
            Ok(_) if !served(&name) => {}
            Ok(_) => files.push((path, entry.path())),
            Err(_) => {}
        }
    }
}

fn served(name: &str) -> bool {
    !(name.ends_with(".map")
        || name.starts_with('.')
        || name.eq_ignore_ascii_case("thumbs.db")
        || name.eq_ignore_ascii_case("desktop.ini"))
}

const RT_ICON: u16 = 3;
const RT_GROUP_ICON: u16 = 14;
const RT_VERSION: u16 = 16;
const LANG_EN_US: u16 = 0x0409;

fn pad4(buf: &mut Vec<u8>) {
    while !buf.len().is_multiple_of(4) {
        buf.push(0);
    }
}

/// One resource with an ordinal type and name.
fn resource(out: &mut Vec<u8>, kind: u16, name: u16, flags: u16, language: u16, data: &[u8]) {
    out.extend((data.len() as u32).to_le_bytes());
    out.extend(32u32.to_le_bytes()); // header size
    out.extend(0xFFFFu16.to_le_bytes());
    out.extend(kind.to_le_bytes());
    out.extend(0xFFFFu16.to_le_bytes());
    out.extend(name.to_le_bytes());
    out.extend(0u32.to_le_bytes()); // data version
    out.extend(flags.to_le_bytes());
    out.extend(language.to_le_bytes());
    out.extend(0u32.to_le_bytes()); // version
    out.extend(0u32.to_le_bytes()); // characteristics
    out.extend(data);
    pad4(out);
}

fn resource_file(ico: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    // Every .res file starts with an empty entry.
    resource(&mut out, 0, 0, 0, 0, &[]);

    let u16_at = |at: usize| u16::from_le_bytes([ico[at], ico[at + 1]]);
    let u32_at = |at: usize| u32::from_le_bytes([ico[at], ico[at + 1], ico[at + 2], ico[at + 3]]);
    assert!(
        ico.len() > 6 && u16_at(2) == 1,
        "assets/kerf.ico is not an icon file"
    );
    let count = u16_at(4) as usize;
    let mut group = Vec::new();
    group.extend(0u16.to_le_bytes());
    group.extend(1u16.to_le_bytes());
    group.extend((count as u16).to_le_bytes());
    for i in 0..count {
        let entry = 6 + i * 16;
        let (bytes, offset) = (u32_at(entry + 8) as usize, u32_at(entry + 12) as usize);
        let id = (i + 1) as u16;
        resource(
            &mut out,
            RT_ICON,
            id,
            0x1010,
            LANG_EN_US,
            &ico[offset..offset + bytes],
        );
        group.extend(&ico[entry..entry + 8]); // width, height, colours, reserved, planes, bit count
        group.extend((bytes as u32).to_le_bytes());
        group.extend(id.to_le_bytes());
    }
    resource(&mut out, RT_GROUP_ICON, 1, 0x1030, LANG_EN_US, &group);
    resource(&mut out, RT_VERSION, 1, 0x0030, LANG_EN_US, &version_info());
    out
}

fn utf16z(text: &str) -> Vec<u8> {
    text.encode_utf16()
        .chain(std::iter::once(0))
        .flat_map(|unit| unit.to_le_bytes())
        .collect()
}

/// A `VS_VERSIONINFO`-style block: length, value length, type, key, value, children.
fn block(key: &str, value: &[u8], value_len: u16, text: bool, children: &[Vec<u8>]) -> Vec<u8> {
    let mut buf = vec![0, 0];
    buf.extend(value_len.to_le_bytes());
    buf.extend((text as u16).to_le_bytes());
    buf.extend(utf16z(key));
    pad4(&mut buf);
    buf.extend(value);
    for child in children {
        pad4(&mut buf);
        buf.extend(child);
    }
    let len = buf.len() as u16;
    buf[0..2].copy_from_slice(&len.to_le_bytes());
    buf
}

fn version_info() -> Vec<u8> {
    let num = |key: &str| {
        std::env::var(key)
            .ok()
            .and_then(|v| v.parse::<u32>().ok())
            .unwrap_or(0)
    };
    let (major, minor, patch) = (
        num("CARGO_PKG_VERSION_MAJOR"),
        num("CARGO_PKG_VERSION_MINOR"),
        num("CARGO_PKG_VERSION_PATCH"),
    );
    let version = std::env::var("CARGO_PKG_VERSION").unwrap_or_default();
    let prerelease = !std::env::var("CARGO_PKG_VERSION_PRE")
        .unwrap_or_default()
        .is_empty();

    let mut fixed = Vec::new();
    for value in [
        0xFEEF_04BDu32,        // signature
        0x0001_0000,           // structure version
        (major << 16) | minor, // file version
        patch << 16,
        (major << 16) | minor, // product version
        patch << 16,
        0x3F,                             // flags mask
        if prerelease { 0x2 } else { 0 }, // VS_FF_PRERELEASE
        0x0004_0004,                      // VOS_NT_WINDOWS32
        0x1,                              // VFT_APP
        0,
        0,
        0,
    ] {
        fixed.extend(value.to_le_bytes());
    }

    let string = |key: &str, value: &str| {
        let words = value.encode_utf16().count() as u16 + 1;
        block(key, &utf16z(value), words, true, &[])
    };
    let strings = vec![
        string("CompanyName", "KERF"),
        string("FileDescription", "KERF - Microstructure Execution Desk"),
        string("FileVersion", &version),
        string("InternalName", "kerf"),
        string("LegalCopyright", "(c) 2026 KERF — BSL-1.1 (see LICENSE)"),
        string("OriginalFilename", "kerf.exe"),
        string("ProductName", "KERF"),
        string("ProductVersion", &version),
    ];
    let table = block("040904B0", &[], 0, true, &strings);
    let string_info = block("StringFileInfo", &[], 0, true, &[table]);
    let translation = block("Translation", &[0x09, 0x04, 0xB0, 0x04], 4, false, &[]);
    let var_info = block("VarFileInfo", &[], 0, true, &[translation]);
    block(
        "VS_VERSION_INFO",
        &fixed,
        fixed.len() as u16,
        false,
        &[string_info, var_info],
    )
}
