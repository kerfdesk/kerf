// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! KERF Script for the browser: the engine of `kerf-script` built to WebAssembly, so the desk's
//! page and the website's `/demo` run exactly the same code as the desk.
//!
//! The module has no imports. A caller writes a JSON request into memory it got from
//! [`kerf_alloc`], calls [`kerf_call`] with it (the memory is taken over and freed), and reads
//! the answer's bytes at [`kerf_result`] (the length is what `kerf_call` returned). Requests:
//!
//! - `{"op": "run", "source", "bars", "inputs"}`: the script's output
//! - `{"op": "backtest", "source", "bars", "inputs", "config", "funding"}`:
//!   `{"output", "report", "csv"}`
//! - `{"op": "library"}`: the built-in scripts and the names the language knows
//! - `{"op": "inputs", "source"}`: the inputs a script declares

use std::cell::RefCell;
use std::collections::BTreeMap;

use kerf_script::{BacktestConfig, Bars, FundingRate};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
struct Request {
    op: String,
    #[serde(default)]
    source: String,
    #[serde(default)]
    bars: Bars,
    #[serde(default)]
    inputs: BTreeMap<String, f64>,
    #[serde(default)]
    config: BacktestConfig,
    #[serde(default)]
    funding: Vec<FundingRate>,
}

fn error(message: &str) -> Value {
    json!({ "ok": false, "error": { "message": message, "line": 1, "col": 1 } })
}

/// Answers one JSON request with JSON.
pub fn handle(request: &str) -> String {
    let request: Request = match serde_json::from_str(request) {
        Ok(r) => r,
        Err(e) => return error(&format!("the request is not valid: {e}")).to_string(),
    };
    let answer = match request.op.as_str() {
        "run" => serde_json::to_value(kerf_script::run(
            &request.source,
            &request.bars,
            &request.inputs,
        ))
        .unwrap_or_else(|e| error(&e.to_string())),
        "backtest" => {
            let out = kerf_script::run(&request.source, &request.bars, &request.inputs);
            if out.ok {
                let report = kerf_script::backtest(
                    &request.bars,
                    &out.signals,
                    &out.settings,
                    &request.funding,
                    &request.config,
                );
                let csv = kerf_script::trades_csv(&report);
                json!({ "output": out, "report": report, "csv": csv })
            } else {
                json!({ "output": out, "report": null })
            }
        }
        "library" => json!({
            "library": kerf_script::library(),
            "functions": kerf_script::functions(),
            "series": kerf_script::series_names(),
            "statements": kerf_script::statements(),
            "schema_version": kerf_script::SCHEMA_VERSION,
        }),
        "inputs" => match kerf_script::inputs_of(&request.source) {
            Ok(inputs) => json!({ "ok": true, "inputs": inputs }),
            Err(e) => json!({ "ok": false, "error": e }),
        },
        other => error(&format!("{other:?} is not a request of KERF Script")),
    };
    answer.to_string()
}

thread_local! {
    static RESULT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

/// `len` bytes for a request.
#[no_mangle]
pub extern "C" fn kerf_alloc(len: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; len].into_boxed_slice()).cast::<u8>()
}

/// Runs the request in `ptr..ptr + len` (memory from [`kerf_alloc`] of that length, taken over
/// here) and returns the length of the answer at [`kerf_result`].
///
/// # Safety
/// `ptr` must come from `kerf_alloc(len)` and not be used after this call.
#[no_mangle]
pub unsafe extern "C" fn kerf_call(ptr: *mut u8, len: usize) -> usize {
    // SAFETY: the caller hands back the boxed slice `kerf_alloc(len)` made
    let bytes: Box<[u8]> = unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)) };
    let answer = handle(&String::from_utf8_lossy(&bytes));
    RESULT.with(|r| {
        *r.borrow_mut() = answer.into_bytes();
        r.borrow().len()
    })
}

/// Where the last answer is (valid until the next call).
#[no_mangle]
pub extern "C" fn kerf_result() -> *const u8 {
    RESULT.with(|r| r.borrow().as_ptr())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests_are_answered_in_json() {
        let bars = Bars::from_closes(&[1.0, 2.0, 3.0, 4.0, 5.0, 4.0, 3.0, 4.0, 5.0, 6.0]);
        let run = json!({ "op": "run", "source": "plot_line(\"s\", sma(close, 2))", "bars": bars });
        let out: Value = serde_json::from_str(&handle(&run.to_string())).unwrap();
        assert_eq!(out["ok"], true);
        assert_eq!(out["plots"][0]["values"][1], 1.5);
        let test = json!({
            "op": "backtest", "bars": bars,
            "source": "enter_long(close > close[1])\nexit_long(close < close[1])",
            "config": { "order_usd": 100, "taker_bps": 0, "slippage_bps": 0 },
        });
        let out: Value = serde_json::from_str(&handle(&test.to_string())).unwrap();
        assert!(
            out["report"]["metrics"]["trades"].as_u64().unwrap() >= 1,
            "{out}"
        );
        assert!(out["csv"].as_str().unwrap().starts_with("side,"));
        let lib: Value = serde_json::from_str(&handle(r#"{"op":"library"}"#)).unwrap();
        assert!(lib["library"].as_array().unwrap().len() >= 17);
        let bad: Value = serde_json::from_str(&handle("not json")).unwrap();
        assert_eq!(bad["ok"], false);
        let unknown: Value = serde_json::from_str(&handle(r#"{"op":"fly"}"#)).unwrap();
        assert!(unknown["error"]["message"]
            .as_str()
            .unwrap()
            .contains("fly"));
    }

    #[test]
    fn the_memory_calls_round_trip() {
        let request = br#"{"op":"inputs","source":"input n = 3"}"#;
        let ptr = kerf_alloc(request.len());
        // SAFETY: `ptr` holds request.len() bytes just made by kerf_alloc
        unsafe { std::ptr::copy_nonoverlapping(request.as_ptr(), ptr, request.len()) };
        // SAFETY: handed back once, with its length
        let len = unsafe { kerf_call(ptr, request.len()) };
        // SAFETY: the answer lives until the next call
        let answer = unsafe { std::slice::from_raw_parts(kerf_result(), len) };
        let value: Value = serde_json::from_slice(answer).unwrap();
        assert_eq!(value["inputs"][0]["value"], 3.0);
    }
}
