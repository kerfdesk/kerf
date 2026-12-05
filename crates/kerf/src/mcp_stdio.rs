//! `kerf --mcp`: the desk's MCP server over stdio, for clients that start a program (Claude
//! Desktop and the like). Each line read from stdin is one JSON-RPC message, passed as it is to
//! `POST /mcp` of the desk running on the same config (its address from the config, its token
//! from `kerf-mcp.token`); each answer is written to stdout as one line. Nothing else ever goes to
//! stdout. It talks to 127.0.0.1 only, with plain HTTP/1.1 over a local socket.

use std::io::{BufRead, Write};
use std::net::SocketAddr;
use std::path::Path;

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::mcp::{MCP_PATH, TRANSPORT_HEADER};

/// The largest answer read from the desk.
const MAX_ANSWER_BYTES: usize = 4 * 1024 * 1024;

/// The desk's address from its bind setting: loopback only, whatever the setting says.
pub fn desk_addr(bind: &str) -> Result<SocketAddr, String> {
    let addr: SocketAddr = bind
        .parse()
        .map_err(|_| format!("the desk's bind address {bind:?} is not an address and port"))?;
    if !addr.ip().is_loopback() {
        return Err(format!(
            "the desk listens on {addr}, not on this machine's loopback: MCP over stdio talks to 127.0.0.1 only"
        ));
    }
    Ok(addr)
}

/// An HTTP/1.1 answer: status and body (a chunked body is put back together).
pub fn parse_answer(raw: &[u8]) -> Result<(u16, Vec<u8>), String> {
    let split = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or("the desk's answer has no end of headers")?;
    let head = std::str::from_utf8(&raw[..split]).map_err(|_| "the desk's headers are not text")?;
    let mut lines = head.split("\r\n");
    let status = lines
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or("the desk's answer has no status")?;
    let mut chunked = false;
    let mut length: Option<usize> = None;
    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let (name, value) = (name.trim().to_ascii_lowercase(), value.trim());
        if name == "transfer-encoding" && value.to_ascii_lowercase().contains("chunked") {
            chunked = true;
        } else if name == "content-length" {
            length = value.parse().ok();
        }
    }
    let body = &raw[split + 4..];
    let body = if chunked {
        dechunk(body)?
    } else if let Some(n) = length {
        body.get(..n)
            .ok_or("the desk's answer is shorter than it said")?
            .to_vec()
    } else {
        body.to_vec()
    };
    Ok((status, body))
}

fn dechunk(mut body: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    loop {
        let end = body
            .windows(2)
            .position(|w| w == b"\r\n")
            .ok_or("a chunk without its size line")?;
        let size_text = std::str::from_utf8(&body[..end]).map_err(|_| "a bad chunk size")?;
        let size = usize::from_str_radix(size_text.split(';').next().unwrap_or("").trim(), 16)
            .map_err(|_| "a bad chunk size")?;
        body = &body[end + 2..];
        if size == 0 {
            return Ok(out);
        }
        out.extend_from_slice(body.get(..size).ok_or("a chunk shorter than it said")?);
        body = body.get(size + 2..).ok_or("a chunk without its end")?;
    }
}

/// One message to the desk; the answer's status and body.
async fn post(addr: SocketAddr, token: &str, body: &str) -> Result<(u16, Vec<u8>), String> {
    let mut stream = tokio::net::TcpStream::connect(addr)
        .await
        .map_err(|_| format!("no KERF desk answers on {addr}: start the desk first"))?;
    let request = format!(
        "POST {MCP_PATH} HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\n{TRANSPORT_HEADER}: stdio\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream
        .write_all(request.as_bytes())
        .await
        .map_err(|e| format!("the desk's connection failed: {e}"))?;
    let mut raw = Vec::new();
    let mut chunk = [0u8; 16 * 1024];
    loop {
        let n = stream
            .read(&mut chunk)
            .await
            .map_err(|e| format!("the desk's answer was cut: {e}"))?;
        if n == 0 {
            break;
        }
        raw.extend_from_slice(&chunk[..n]);
        if raw.len() > MAX_ANSWER_BYTES {
            return Err("the desk's answer is larger than 4 MiB".into());
        }
    }
    parse_answer(&raw)
}

/// What the client gets for one line: the desk's answer, or an error in the request's name (a
/// notification gets nothing).
pub async fn relay(addr: SocketAddr, token: Option<&str>, line: &str) -> Option<String> {
    let id = serde_json::from_str::<Value>(line)
        .ok()
        .and_then(|v| v.get("id").cloned())
        .filter(|id| !id.is_null());
    let failed = |message: String| {
        id.as_ref().map(|id| {
            json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32001, "message": message } })
                .to_string()
        })
    };
    let Some(token) = token else {
        return failed(
            "MCP has no token yet: switch MCP on in the desk (Setup -> MCP), then start this client again".into(),
        );
    };
    match post(addr, token, line).await {
        Ok((202, _)) => None,
        Ok((_, body)) if !body.is_empty() => {
            let text = String::from_utf8_lossy(&body).trim().to_string();
            // the desk's refusals carry no id: give them the request's
            match serde_json::from_str::<Value>(&text) {
                Ok(mut v) if v.get("error").is_some() && v["id"].is_null() => {
                    id.as_ref()?;
                    v["id"] = id.clone().unwrap_or(Value::Null);
                    Some(v.to_string())
                }
                Ok(v) => id.as_ref().map(|_| v.to_string()),
                Err(_) => failed(format!("the desk answered: {text}")),
            }
        }
        Ok((status, _)) => failed(format!("the desk answered HTTP {status}")),
        Err(error) => failed(error),
    }
}

/// Runs the bridge until stdin ends. The token is read again for every line, so a token rotated
/// in Setup is picked up without restarting the client.
pub fn run(dir: &Path, bind: &str) -> anyhow::Result<()> {
    let addr = desk_addr(bind).map_err(anyhow::Error::msg)?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    for line in stdin.lock().lines() {
        let line = line?;
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let token = crate::config::load_mcp_token(dir);
        if let Some(answer) = runtime.block_on(relay(addr, token.as_deref(), line)) {
            writeln!(stdout, "{answer}")?;
            stdout.flush()?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_loopback_desk_is_reached() {
        assert_eq!(desk_addr("127.0.0.1:8787").unwrap().port(), 8787);
        assert!(desk_addr("[::1]:8788").is_ok());
        assert!(desk_addr("0.0.0.0:8787").is_err());
        assert!(desk_addr("192.168.1.5:8787").is_err());
        assert!(desk_addr("localhost").is_err());
    }

    #[test]
    fn answers_are_read_plain_and_chunked() {
        let plain = b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 11\r\n\r\n{\"a\":1}xxxx";
        assert_eq!(
            parse_answer(plain).unwrap(),
            (200, b"{\"a\":1}xxxx".to_vec())
        );
        let chunked = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n{\"a\"\r\n3\r\n:1}\r\n0\r\n\r\n";
        assert_eq!(parse_answer(chunked).unwrap(), (200, b"{\"a\":1}".to_vec()));
        let accepted = b"HTTP/1.1 202 Accepted\r\ncontent-length: 0\r\n\r\n";
        assert_eq!(parse_answer(accepted).unwrap(), (202, Vec::new()));
        assert!(parse_answer(b"garbage").is_err());
        assert!(parse_answer(b"HTTP/1.1 200 OK\r\ncontent-length: 50\r\n\r\nshort").is_err());
    }

    #[tokio::test]
    async fn a_missing_desk_or_token_answers_in_the_request_name() {
        // nothing listens on this port
        let addr: SocketAddr = "127.0.0.1:9".parse().unwrap();
        let ask = r#"{"jsonrpc":"2.0","id":7,"method":"tools/list"}"#;
        let answer: Value =
            serde_json::from_str(&relay(addr, Some("t"), ask).await.unwrap()).unwrap();
        assert_eq!(answer["id"], 7);
        assert!(answer["error"]["message"]
            .as_str()
            .unwrap()
            .contains("start the desk"));
        let answer: Value = serde_json::from_str(&relay(addr, None, ask).await.unwrap()).unwrap();
        assert!(answer["error"]["message"]
            .as_str()
            .unwrap()
            .contains("switch MCP on"));
        // a notification gets nothing back, whatever happened
        let note = r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#;
        assert!(relay(addr, Some("t"), note).await.is_none());
    }
}
