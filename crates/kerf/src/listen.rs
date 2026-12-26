// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The desk's listening socket, and what is said when the port is taken.
//!
//! Binding is exclusive. On Unix `SO_REUSEADDR` is set, so that a port a desk has just closed can
//! be taken again at once (its connections still in TIME_WAIT do not block it). On Windows it is
//! NOT set: there it lets a second process bind a port that is in use and splits the traffic
//! between the two, which hides a conflict instead of reporting it. A port that a quitting desk is
//! still releasing is asked for again for a moment; one that stays taken is looked at (is it a KERF
//! desk or another program?) and the start ends with a sentence that says which, instead of a raw
//! operating-system error.

use std::io::{Read, Write};
use std::net::SocketAddr;
use std::time::{Duration, Instant};

/// How long a port that a desk is quitting is asked for again.
pub const PATIENCE: Duration = Duration::from_secs(2);
const RETRY_EVERY: Duration = Duration::from_millis(100);

/// Who holds a port that cannot be bound.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Holder {
    /// a KERF desk answers `/api/health`
    Desk {
        version: Option<String>,
        /// it is quitting: its listener closes within moments
        stopping: bool,
    },
    /// something accepts connections and is no KERF desk (or answers nothing)
    Other,
    /// nothing accepts a connection there now (a socket that is just being closed)
    Nobody,
}

/// Why the port could not be had.
#[derive(Debug)]
pub enum BindError {
    Taken(Holder),
    /// refused for another reason (a reserved range, no right, an address that does not exist)
    Other(std::io::Error),
}

fn socket_for(address: SocketAddr) -> std::io::Result<tokio::net::TcpSocket> {
    let socket = if address.is_ipv4() {
        tokio::net::TcpSocket::new_v4()?
    } else {
        tokio::net::TcpSocket::new_v6()?
    };
    // Unix only: see the module's text. Nothing is set on Windows.
    #[cfg(unix)]
    socket.set_reuseaddr(true)?;
    Ok(socket)
}

/// One attempt at an exclusive listener.
pub fn try_bind(address: SocketAddr) -> std::io::Result<tokio::net::TcpListener> {
    let socket = socket_for(address)?;
    socket.bind(address)?;
    socket.listen(1024)
}

/// Asks what answers at `address`: a connection, then `GET /api/health`. Blocking (at most about
/// three seconds): called from a blocking thread.
pub fn probe_holder(address: SocketAddr) -> Holder {
    let Ok(mut stream) = std::net::TcpStream::connect_timeout(&address, Duration::from_millis(800))
    else {
        return Holder::Nobody;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let request = format!("GET /api/health HTTP/1.0\r\nHost: {address}\r\n\r\n");
    let mut response = String::new();
    if stream.write_all(request.as_bytes()).is_ok() {
        let _ = stream.read_to_string(&mut response);
    }
    holder_from_response(&response)
}

/// What a `/api/health` answer says of its sender.
pub fn holder_from_response(response: &str) -> Holder {
    if !response.contains("\"app\":\"kerf\"") {
        return Holder::Other;
    }
    let version = response
        .split("\"version\":\"")
        .nth(1)
        .and_then(|rest| rest.split('"').next())
        .filter(|text| !text.is_empty() && text.len() < 32)
        .map(str::to_string);
    Holder::Desk {
        version,
        stopping: response.contains("\"stopping\":true"),
    }
}

/// The desk's listener on `address`. A port that is taken is asked for again for `patience` when
/// its holder may be letting go (a quitting desk, a socket just closed), and reported at once when
/// a desk that stays holds it. `probe` says who holds the port (`probe_holder`, or a stand-in).
pub async fn bind_desk(
    address: SocketAddr,
    patience: Duration,
    probe: fn(SocketAddr) -> Holder,
) -> Result<tokio::net::TcpListener, BindError> {
    let started = Instant::now();
    loop {
        let error = match try_bind(address) {
            Ok(listener) => return Ok(listener),
            Err(error) => error,
        };
        if error.kind() != std::io::ErrorKind::AddrInUse {
            return Err(BindError::Other(error));
        }
        let holder = tokio::task::spawn_blocking(move || probe(address))
            .await
            .unwrap_or(Holder::Other);
        let letting_go = matches!(holder, Holder::Nobody | Holder::Desk { stopping: true, .. });
        if !letting_go || started.elapsed() >= patience {
            return Err(BindError::Taken(holder));
        }
        tokio::time::sleep(RETRY_EVERY).await;
    }
}

/// What the person is told when the port is taken: who holds it, how to reach or stop it, and how
/// to start this desk on another port. `config` is the file a `bind` setting would go into.
pub fn busy_port_message(address: SocketAddr, holder: &Holder, config: &std::path::Path) -> String {
    let port = address.port();
    let other_port = format!(
        "To start this desk on another port, run: kerf run --bind 127.0.0.1:<port> (or set bind = \"127.0.0.1:<port>\" in {}).",
        config.display()
    );
    match holder {
        Holder::Desk {
            version,
            stopping: false,
        } => {
            let version = version
                .as_deref()
                .map(|v| format!(" (version {v})"))
                .unwrap_or_default();
            format!(
                "Port {port} is held by another KERF desk{version}, one that uses a different config folder. Reach it at http://{address} (its own window, or the sign-in address its start printed), or stop it with QUIT ENGINE in its window and start KERF again. {other_port}"
            )
        }
        Holder::Desk { stopping: true, .. } => format!(
            "Port {port} is still held by a KERF desk that is shutting down. Wait a few seconds and start KERF again. {other_port}"
        ),
        Holder::Other | Holder::Nobody => {
            let find = if cfg!(windows) {
                format!("To see which program it is: netstat -ano | findstr :{port}")
            } else {
                format!("To see which program it is: lsof -i :{port}")
            };
            let what = if *holder == Holder::Nobody {
                "another program (it does not answer, so it may be closing)"
            } else {
                "another program, not by KERF"
            };
            format!(
                "Port {port} is used by {what}. Close that program and start KERF again. {find}. {other_port}"
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LOOPBACK: &str = "127.0.0.1:0";

    /// A server that answers `/api/health` with `body` to every connection, until dropped.
    fn health_server(
        body: &'static str,
    ) -> (SocketAddr, std::sync::Arc<std::sync::atomic::AtomicBool>) {
        let listener = std::net::TcpListener::bind(LOOPBACK).unwrap();
        let address = listener.local_addr().unwrap();
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let done = stop.clone();
        listener.set_nonblocking(true).unwrap();
        std::thread::spawn(move || {
            while !done.load(std::sync::atomic::Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        let mut request = [0u8; 512];
                        let _ = stream.read(&mut request);
                        let _ = stream.write_all(
                            format!(
                                "HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n\r\n{body}"
                            )
                            .as_bytes(),
                        );
                    }
                    Err(_) => std::thread::sleep(Duration::from_millis(10)),
                }
            }
        });
        (address, stop)
    }

    #[test]
    fn health_answers_are_read() {
        assert_eq!(
            holder_from_response("HTTP/1.0 200 OK\r\n\r\n{\"app\":\"kerf\",\"version\":\"1.1.0\",\"stopping\":false}"),
            Holder::Desk {
                version: Some("1.1.0".into()),
                stopping: false
            }
        );
        assert_eq!(
            holder_from_response("{\"app\":\"kerf\",\"stopping\":true}"),
            Holder::Desk {
                version: None,
                stopping: true
            }
        );
        // an older desk answers without the field: it is not quitting as far as anyone knows
        assert!(matches!(
            holder_from_response("{\"app\":\"kerf\",\"version\":\"1.0.0\"}"),
            Holder::Desk {
                stopping: false,
                ..
            }
        ));
        assert_eq!(holder_from_response("{\"app\":\"other\"}"), Holder::Other);
        assert_eq!(holder_from_response(""), Holder::Other);
    }

    #[tokio::test]
    async fn a_free_port_is_bound_and_a_taken_one_is_not_shared() {
        let free = std::net::TcpListener::bind(LOOPBACK).unwrap();
        let address = free.local_addr().unwrap();
        drop(free);
        let first = bind_desk(address, PATIENCE, probe_holder).await.unwrap();
        assert_eq!(first.local_addr().unwrap(), address);
        // exclusive: on Windows there is no SO_REUSEADDR to let a second one in, and on Unix a
        // listening port is never shared
        let second = try_bind(address);
        assert_eq!(
            second.err().map(|e| e.kind()),
            Some(std::io::ErrorKind::AddrInUse)
        );
        drop(first);
    }

    #[tokio::test]
    async fn a_port_a_desk_is_releasing_is_asked_for_again() {
        let held = std::net::TcpListener::bind(LOOPBACK).unwrap();
        let address = held.local_addr().unwrap();
        // The holder answers nothing (a closing socket), and lets go after a moment.
        let release = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(400));
            drop(held);
        });
        fn nobody(_: SocketAddr) -> Holder {
            Holder::Nobody
        }
        // (a patience of eight seconds, not two: the port goes after 400 ms, and a hot machine
        // that is late by a second must still find it)
        let patience = PATIENCE * 4;
        let started = Instant::now();
        let listener = bind_desk(address, patience, nobody)
            .await
            .expect("the port is free after a moment");
        assert!(started.elapsed() >= Duration::from_millis(300));
        assert!(started.elapsed() < patience, "{:?}", started.elapsed());
        assert_eq!(listener.local_addr().unwrap(), address);
        release.join().unwrap();
    }

    #[tokio::test]
    async fn a_port_held_by_a_foreign_program_is_named_after_a_short_wait() {
        // accepts, never answers
        let held = std::net::TcpListener::bind(LOOPBACK).unwrap();
        let address = held.local_addr().unwrap();
        let started = Instant::now();
        let error = bind_desk(address, Duration::from_millis(300), probe_holder)
            .await
            .expect_err("taken");
        // the probe waits for the silent program (its read timeout), the wait is not 2 s of retries
        assert!(
            started.elapsed() < crate::test_timing::fuse_secs(8),
            "{:?}",
            started.elapsed()
        );
        let BindError::Taken(holder) = error else {
            panic!("{error:?}")
        };
        assert_eq!(holder, Holder::Other);
        let message = busy_port_message(address, &holder, std::path::Path::new("kerf.toml"));
        assert!(
            message.contains(&format!(
                "Port {} is used by another program, not by KERF",
                address.port()
            )),
            "{message}"
        );
        assert!(message.contains("--bind 127.0.0.1:<port>"), "{message}");
        assert!(message.contains("kerf.toml"), "{message}");
        drop(held);
    }

    #[tokio::test]
    async fn a_port_held_by_another_desk_says_where_it_is_and_how_to_stop_it() {
        let (address, stop) =
            health_server("{\"app\":\"kerf\",\"version\":\"1.1.0\",\"stopping\":false}");
        // (a patience of eight seconds: the retries it spares would take all of them)
        let started = Instant::now();
        let error = bind_desk(address, PATIENCE * 4, probe_holder)
            .await
            .expect_err("taken");
        // a desk that stays is reported at once, without the retries
        assert!(started.elapsed() < PATIENCE * 2, "{:?}", started.elapsed());
        let BindError::Taken(holder) = error else {
            panic!("{error:?}")
        };
        assert_eq!(
            holder,
            Holder::Desk {
                version: Some("1.1.0".into()),
                stopping: false
            }
        );
        let message = busy_port_message(address, &holder, std::path::Path::new("kerf.toml"));
        assert!(
            message.contains("another KERF desk (version 1.1.0)"),
            "{message}"
        );
        assert!(message.contains(&format!("http://{address}")), "{message}");
        assert!(message.contains("QUIT ENGINE"), "{message}");
        assert!(message.contains("--bind"), "{message}");
        stop.store(true, std::sync::atomic::Ordering::SeqCst);
    }

    #[test]
    fn a_quitting_desk_and_a_silent_socket_have_their_own_words() {
        let address: SocketAddr = "127.0.0.1:8787".parse().unwrap();
        let config = std::path::Path::new("kerf.toml");
        let quitting = busy_port_message(
            address,
            &Holder::Desk {
                version: None,
                stopping: true,
            },
            config,
        );
        assert!(quitting.contains("shutting down"), "{quitting}");
        let silent = busy_port_message(address, &Holder::Nobody, config);
        assert!(silent.contains("does not answer"), "{silent}");
        assert!(silent.contains(":8787"), "{silent}");
    }

    #[tokio::test]
    async fn another_failure_is_not_taken_for_a_busy_port() {
        // an address that is not this machine's: refused, and not by "in use"
        let address: SocketAddr = "203.0.113.7:8787".parse().unwrap();
        match bind_desk(address, PATIENCE, probe_holder).await {
            Err(BindError::Other(error)) => {
                assert_ne!(error.kind(), std::io::ErrorKind::AddrInUse)
            }
            other => panic!("{other:?}"),
        }
    }
}
