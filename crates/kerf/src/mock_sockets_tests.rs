// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The sockets a desk and its mock exchange hold (Linux: read from `/proc/self/fd`).
//!
//! The suite runs a dozen desks at once, each on a mock of its own over real loopback sockets, and
//! every connection costs two descriptors (the client's end and the mock's accepted end, both in
//! this process) against the runner's limit of 1,024. In 1.2.3 the copy tests alone peaked near
//! 970 of them at twelve threads and now and then failed on "a free local port" (`EMFILE`): the
//! desk's HTTP client kept every connection it had ever needed at once (a start reads up to a
//! dozen things together, and the exchange speaks HTTP/1.1 only, so each is a connection of its
//! own) until the 90-second idle timeout. These tests hold the fix: the client keeps a few idle
//! connections per host and no more, and ten desks that copy one another stay under a stated
//! number of sockets.

use super::mock_exchange_tests::wait_for;
use super::*;
use crate::mock_exchange::{MockExchange, HIP3_DEX};
use hl_core::client::IDLE_CONNECTIONS_PER_HOST;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering as AtomicOrdering};
use std::sync::Mutex;

/// The loopback port of a mock (`http://127.0.0.1:<port>`).
pub(super) fn port_of(api_url: &str) -> u16 {
    api_url
        .rsplit(':')
        .next()
        .and_then(|port| port.parse().ok())
        .expect("a mock's address ends in its port")
}

/// The sockets this process holds to or from the mocks on `ports`: (client ends, accepted ends).
/// A listener is neither. Both ends live in this process, so a connection costs two descriptors.
pub(super) fn sockets_of(ports: &[u16]) -> (usize, usize) {
    // inode -> (local port, remote port, state), the kernel's table of the TCP sockets
    let mut table: HashMap<u64, (u16, u16, String)> = HashMap::new();
    for file in ["/proc/net/tcp", "/proc/net/tcp6"] {
        let Ok(text) = std::fs::read_to_string(file) else {
            continue;
        };
        for line in text.lines().skip(1) {
            let field: Vec<&str> = line.split_whitespace().collect();
            if field.len() < 10 {
                continue;
            }
            let port = |address: &str| {
                address
                    .rsplit(':')
                    .next()
                    .and_then(|hex| u16::from_str_radix(hex, 16).ok())
            };
            if let (Some(local), Some(remote), Ok(inode)) =
                (port(field[1]), port(field[2]), field[9].parse::<u64>())
            {
                table.insert(inode, (local, remote, field[3].to_string()));
            }
        }
    }
    let wanted: HashSet<u16> = ports.iter().copied().collect();
    let (mut clients, mut accepted) = (0, 0);
    let Ok(fds) = std::fs::read_dir("/proc/self/fd") else {
        return (0, 0);
    };
    for fd in fds.flatten() {
        let Ok(target) = std::fs::read_link(fd.path()) else {
            continue;
        };
        let Some(inode) = target
            .to_str()
            .and_then(|t| t.strip_prefix("socket:["))
            .and_then(|t| t.strip_suffix(']'))
            .and_then(|t| t.parse::<u64>().ok())
        else {
            continue;
        };
        let Some((local, remote, state)) = table.get(&inode) else {
            continue;
        };
        // state 0A is LISTEN: the mock's listener, not a connection
        if state == "0A" {
            continue;
        }
        if wanted.contains(local) {
            accepted += 1;
        } else if wanted.contains(remote) {
            clients += 1;
        }
    }
    (clients, accepted)
}

/// Samples [`sockets_of`] every few milliseconds on a thread of its own and keeps the highest
/// total of the mocks it was told about.
pub(super) struct SocketPeak {
    ports: Arc<Mutex<Vec<u16>>>,
    stop: Arc<AtomicBool>,
    peak: Arc<AtomicUsize>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl SocketPeak {
    pub(super) fn start() -> SocketPeak {
        let ports: Arc<Mutex<Vec<u16>>> = Arc::default();
        let (stop, peak) = (
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicUsize::new(0)),
        );
        let thread = {
            let (ports, stop, peak) = (ports.clone(), stop.clone(), peak.clone());
            std::thread::spawn(move || {
                while !stop.load(AtomicOrdering::Relaxed) {
                    let now = ports.lock().unwrap_or_else(|e| e.into_inner()).clone();
                    let (clients, accepted) = sockets_of(&now);
                    peak.fetch_max(clients + accepted, AtomicOrdering::Relaxed);
                    std::thread::sleep(Duration::from_millis(5));
                }
            })
        };
        SocketPeak {
            ports,
            stop,
            peak,
            thread: Some(thread),
        }
    }

    /// Counts the sockets of the mock at `api_url` from now on.
    pub(super) fn watch(&self, mock: &MockExchange) {
        self.ports
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(port_of(&mock.api_url));
    }

    /// Stops sampling: the most sockets (both ends) the watched mocks had at one moment.
    pub(super) fn finish(mut self) -> usize {
        self.stop.store(true, AtomicOrdering::Relaxed);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
        self.peak.load(AtomicOrdering::Relaxed)
    }
}

/// A burst of reads leaves at most [`IDLE_CONNECTIONS_PER_HOST`] connections open, not as many as
/// were in flight at once: the exchange speaks HTTP/1.1 only, so twelve reads together are twelve
/// connections, and without a bound the client kept all twelve until its idle timeout - for every
/// desk of the process (an account each).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_burst_of_reads_leaves_only_a_few_idle_connections_behind() {
    const BURST: usize = 12;
    let (user, agent) = (Wallet::random().address(), Wallet::random());
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    let port = port_of(&mock.api_url);
    let client = Arc::new(
        HlClient::with_test_endpoint(Network::Testnet, &mock.api_url)
            .expect("a client of the mock"),
    );
    // the mock holds each read of the dex's meta open: all of them are in flight together
    mock.hold_meta(HIP3_DEX, true);
    let reads: Vec<_> = (0..BURST)
        .map(|_| {
            let client = client.clone();
            tokio::spawn(async move {
                // urgent: a burst of the same ordinary read would go out once (one read on its way serves them all)
                client
                    .info_urgent::<Value>(json!({"type": "metaAndAssetCtxs", "dex": HIP3_DEX}))
                    .await
            })
        })
        .collect();
    wait_for("every read of the burst to be in flight", || async {
        (mock.meta_open().0 == BURST).then_some(())
    })
    .await;
    let (together, _) = sockets_of(&[port]);
    assert_eq!(
        together, BURST,
        "{BURST} reads in flight are {BURST} connections (HTTP/1.1)"
    );
    mock.hold_meta(HIP3_DEX, false);
    for read in reads {
        read.await.unwrap().expect("a read answered");
    }
    // the pool gives the extra connections up as they come back; the close reaches the mock a
    // moment later
    let left = wait_for("the extra connections to be closed", || async {
        let (clients, accepted) = sockets_of(&[port]);
        (clients <= IDLE_CONNECTIONS_PER_HOST && accepted <= IDLE_CONNECTIONS_PER_HOST)
            .then_some(clients)
    })
    .await;
    assert!(left >= 1, "the connection kept warm is still there");
    // and they stay closed: the client does not open them again by itself
    tokio::time::sleep(Duration::from_millis(300)).await;
    let (clients, accepted) = sockets_of(&[port]);
    assert!(
        clients <= IDLE_CONNECTIONS_PER_HOST && accepted <= IDLE_CONNECTIONS_PER_HOST,
        "{clients} client ends and {accepted} accepted ends of idle connections, at most {IDLE_CONNECTIONS_PER_HOST} each"
    );
}

/// The most sockets (both ends of every connection) the mocks of ten copying accounts may hold at
/// one moment (`ten_accounts_copying_hold_a_bounded_number_of_sockets`). Each desk holds three
/// WebSockets and at most [`IDLE_CONNECTIONS_PER_HOST`] idle connections to its mock, both ends in
/// this process: ten desks are 140 sockets, and the start of the desk that is just coming up adds
/// the connections its burst has open at once. Measured on the runner (Linux, 12 threads, other
/// jobs running): 158 and 160 with a bound of four, 120 with two, 378 with none. 200 leaves room for
/// a slow machine and fails for a pool that keeps more than about six.
pub(super) const TEN_ACCOUNTS_SOCKET_BOUND: usize = 200;
