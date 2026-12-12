//! KERF: a local, non-custodial execution terminal for Hyperliquid. It talks to the exchange, runs
//! the engines and serves its own web UI on `http://127.0.0.1:8787`. Keys stay on this machine.
//!
//! Two binaries share this library: `kerf` (GUI subsystem on Windows, so a double-click opens no
//! console) and `kerf-cli` (the console build, shipped as `kerf.com` on Windows).

pub mod analytics;
pub mod api;
pub mod app;
mod cli;
pub mod config;
pub mod core;
pub mod desks;
pub mod desks_group;
pub mod ext_api;
pub mod extensions;
pub mod import;
mod ip_slots;
pub mod journal;
pub mod keep_awake;
pub mod keystore;
pub mod l2cli;
pub mod l2fmt;
pub mod l2rec;
pub mod l2run;
#[cfg(test)]
mod l2testdata;
pub mod layouts;
mod listen;
pub mod mcp;
pub mod mcp_stdio;
pub mod mcp_tools;
#[cfg(test)]
mod mock_exchange;
mod paper;
pub mod parquet;
pub mod places;
pub mod prefs;
pub mod recorder;
pub mod schema;
pub mod script_runner;
pub mod scripts;
#[cfg(kerf_shell)]
mod shell;
mod standing;
mod tape;
pub mod tca;
#[cfg(test)]
mod test_timing;
pub mod theme;
mod verify;
pub mod window;
pub mod zstd;

pub use app::{start, Frontend};
