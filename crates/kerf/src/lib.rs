// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! KERF: a local, non-custodial execution terminal for Hyperliquid. It talks to the exchange, runs
//! the engines and serves its own web UI on `http://127.0.0.1:8787`. Keys stay on this machine.
//!
//! Two binaries share this library: `kerf` (GUI subsystem on Windows, so a double-click opens no
//! console) and `kerf-cli` (the console build, `kerf-cli.exe` on Windows).

pub mod analytics;
pub mod api;
pub mod app;
mod bot_flow;
mod bot_held;
mod bot_ledger;
mod bot_memory;
mod bot_stream;
mod bot_wall;
pub mod bots;
pub mod chaos;
mod cli;
pub mod config;
pub mod core;
pub mod cost_cli;
pub mod desks;
pub mod desks_group;
mod disk;
pub mod ext_api;
pub mod extensions;
pub mod gate_meter;
pub mod hl_compat;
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
pub mod leaks;
mod listen;
pub mod mcp;
pub mod mcp_stdio;
pub mod mcp_tools;
#[cfg(test)]
mod mock_exchange;
mod noted;
mod paper;
pub mod parquet;
pub mod places;
pub mod prefs;
pub mod read_endpoints;
pub mod receipt;
pub mod recorder;
pub mod remote_desk;
pub mod replay_tape;
pub mod request_key;
pub mod sandbox;
pub mod schema;
pub mod script_runner;
pub mod scripts;
pub mod server_cli;
#[cfg(kerf_shell)]
mod shell;
mod standing;
mod strict;
mod tape;
pub mod tca;
#[cfg(test)]
mod test_timing;
pub mod theme;
mod verify;
pub mod window;
pub mod window_places;
pub mod worth;
pub mod zstd;

pub use app::{start, Frontend};
