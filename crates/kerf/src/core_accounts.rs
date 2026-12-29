// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Every saved account at a glance - equity, margin in use, open positions - read from the
//! exchange, and the sub-accounts a master owns, listed so that each can be saved with one click.
//!
//! The figures are the validator perps clearinghouse and the spot USDC balance of each account
//! (`clearinghouseState` and `spotClearinghouseState`, weight 2 each). HIP-3 dexes keep clearing
//! states of their own: the desk shows them for the active account only.

use super::*;
use futures_util::future::join_all;
use hl_core::client::ip_weight;

/// Accounts one overview reads (two requests each).
pub(super) const OVERVIEW_MAX: usize = 20;

/// The longest a read of Hyperliquid may take when a person is waiting for its answer (the
/// address check of the wallet step, the "Checking" badge of the account). The client itself gives
/// a request 15 s and the reads of the old onboarding came one after the other, so a stall at the
/// start of the process kept the badge at "Checking" for 30 s and more.
pub(super) const CHECK_DEADLINE: Duration = Duration::from_secs(5);

/// Why a read that a person waits for gave nothing.
#[derive(Debug, Clone, PartialEq)]
pub(super) enum Unread {
    /// no answer within the deadline: nothing is known, the address was not judged
    TimedOut,
    /// The deadline ran out while the read waited for room in the minute: Hyperliquid was not asked.
    Queued,
    Failed(String),
}

/// `request` as an `/info` read that ends after `deadline` at the latest.
pub(super) async fn bounded_info(
    client: &HlClient,
    request: Value,
    deadline: Duration,
) -> Result<Value, Unread> {
    let read = tokio::time::timeout(deadline, client.info::<Value>(request));
    match ip_weight::or_queued(read).await {
        (Ok(Ok(value)), _) => Ok(value),
        (Ok(Err(error)), _) => Err(Unread::Failed(error.to_string())),
        (Err(_), true) => Err(Unread::Queued),
        (Err(_), false) => Err(Unread::TimedOut),
    }
}

/// Who waits for a check of an account.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Asks {
    /// a person, on a PAPER desk: the check may use a part of the minute the other reads leave
    Person,
    /// the desk's own timer, or any check of a LIVE desk: that part is the exit's (FLATTEN ALL looks at the orders of
    /// every dex, 220 for eleven, and does not wait)
    Desk,
}

/// `request` as an `/info` read that ends after `deadline` at the latest, in the share of whoever asks.
async fn asked_info(
    client: &HlClient,
    request: Value,
    deadline: Duration,
    asks: Asks,
) -> Result<Value, Unread> {
    if asks == Asks::Desk {
        return bounded_info(client, request, deadline).await;
    }
    let read = tokio::time::timeout(deadline, client.info_awaited::<Value>(request));
    match ip_weight::or_queued(read).await {
        (Ok(Ok(value)), _) => Ok(value),
        (Ok(Err(error)), _) => Err(Unread::Failed(error.to_string())),
        (Err(_), true) => Err(Unread::Queued),
        (Err(_), false) => Err(Unread::TimedOut),
    }
}

/// The last answer of `userRole` of each address and when it came. A check that waited for a read of the same address
/// already on its way takes that read's answer (two checks at once cost the address's allowance once, 60 a read); a check
/// asked later reads again (`Already approved? Check status` reads the exchange now). The move to LIVE takes the role
/// from the core before it (`core_handover`).
fn roles() -> &'static std::sync::Mutex<HashMap<String, (u64, Value)>> {
    static ROLES: std::sync::OnceLock<std::sync::Mutex<HashMap<String, (u64, Value)>>> =
        std::sync::OnceLock::new();
    ROLES.get_or_init(Default::default)
}

/// What an account is (a master, a sub-account and whose) does not change while its wallet is connected: every new core and
/// every look at the approvals asked again, 60 each time. The agent's own role is its approval and is always read.
const ROLE_KEPT_MS: u64 = 60_000;

/// `userRole` of an address; one read for the checks that come while it is on its way. An answer at most `kept_ms` old
/// stands.
async fn user_role(
    client: &HlClient,
    address: Address,
    deadline: Duration,
    kept_ms: u64,
    asks: Asks,
) -> Result<Value, Unread> {
    let key = format!("{}|{}", client.host_key(), address.to_hex());
    // two checks at once (the desk's start and the page's) ask once: the second waits for the first's answer
    let gate = {
        static GATES: std::sync::OnceLock<
            std::sync::Mutex<HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>>,
        > = std::sync::OnceLock::new();
        GATES
            .get_or_init(Default::default)
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            // a person does not stand behind a check of the timer that waits for room in the smaller share
            .entry(format!("{asks:?}|{key}"))
            .or_default()
            .clone()
    };
    let came = now_ms();
    let ends = tokio::time::Instant::now() + deadline;
    // the turn is part of the deadline: behind a read that ran out of time the second check took twice as long
    let Ok(_turn) = tokio::time::timeout_at(ends, gate.lock()).await else {
        return Err(Unread::TimedOut);
    };
    // a read that ended after this check came: it was on its way, its answer is this check's
    if let Some((_, kept)) = roles()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(&key)
        .filter(|(at, _)| *at >= came.saturating_sub(kept_ms))
    {
        return Ok(kept.clone());
    }
    let answer = asked_info(
        client,
        json!({ "type": "userRole", "user": address.to_hex() }),
        ends.saturating_duration_since(tokio::time::Instant::now()),
        asks,
    )
    .await?;
    roles()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .insert(key, (now_ms(), answer.clone()));
    Ok(answer)
}

/// What the wallet step says when the address check ran out of time: what happened, that the
/// address was not rejected, and what to do.
pub(super) fn check_timeout_message(deadline: Duration) -> String {
    format!(
        "Hyperliquid did not answer within {} seconds, so this address could not be checked. It was not rejected: check your connection and press Retry.",
        deadline.as_secs().max(1)
    )
}

/// The same when not one of its reads was sent: they waited for room in the minute, and Hyperliquid was not asked.
pub(super) const CHECK_QUEUED: &str = "KERF has not asked Hyperliquid about this address yet: the requests it may send this minute are used up, and the rest is kept for orders. The address was not rejected: press Retry in a minute.";

/// The four reads of an address preview, all at once, each ended by `deadline`. `Err`: not one of
/// them produced an answer (then a timeout is told as such, and the address stays unjudged).
pub(super) async fn read_preview(
    client: &HlClient,
    user: &str,
    deadline: Duration,
    asks: Asks,
) -> Result<[Option<Value>; 4], String> {
    let read = |kind: &str| {
        asked_info(
            client,
            json!({ "type": kind, "user": user }),
            deadline,
            asks,
        )
    };
    let (role, mode, clearing, spot) = futures_util::join!(
        read("userRole"),
        read("userAbstraction"),
        read("clearinghouseState"),
        read("spotClearinghouseState"),
    );
    let all = [role, mode, clearing, spot];
    if all.iter().all(|read| read.is_err()) {
        let timed_out = all.iter().any(|read| matches!(read, Err(Unread::TimedOut)));
        if all.iter().all(|read| matches!(read, Err(Unread::Queued))) {
            return Err(CHECK_QUEUED.to_string());
        }
        return Err(
            match all.into_iter().find_map(|read| match read {
                Err(Unread::Failed(error)) => Some(error),
                _ => None,
            }) {
                // a refusal is told as it is; silence is not a refusal
                Some(error) if !timed_out => {
                    format!("Hyperliquid did not answer for {user}: {error}")
                }
                _ => check_timeout_message(deadline),
            },
        );
    }
    Ok(all.map(Result::ok))
}

/// What one onboarding round read (`None`: that read failed or ran out of time).
#[derive(Debug, Default, PartialEq)]
pub(super) struct OnboardingRead {
    pub agent_approved: Option<bool>,
    pub approved_tenths: Option<u64>,
    pub role: Option<AccountRole>,
    pub mode: Option<AccountMode>,
}

/// The account's role and mode, whether the agent is approved and how much builder fee the
/// account approved. The reads are independent and go out together, each ended by `deadline`: a
/// stalled one costs one deadline, not one after another. Only a sub-account needs a second round
/// (its master approved the fee, not it).
pub(super) async fn read_onboarding(
    client: &HlClient,
    user: Address,
    agent: Option<Address>,
    builder: Option<Address>,
    deadline: Duration,
    asks: Asks,
) -> OnboardingRead {
    let read = |request: Value| asked_info(client, request, deadline, asks);
    let fee_request = |owner: Address, builder: Address| json!({ "type": "maxBuilderFee", "user": owner.to_hex(), "builder": builder.to_hex() });
    let (role, agent_role, fee, mode) = futures_util::join!(
        user_role(client, user, deadline, ROLE_KEPT_MS, asks),
        async {
            match agent {
                Some(agent) => Some(user_role(client, agent, deadline, 0, asks).await),
                None => None,
            }
        },
        async {
            match builder {
                Some(builder) => Some(read(fee_request(user, builder)).await),
                None => None,
            }
        },
        read(json!({ "type": "userAbstraction", "user": user.to_hex() })),
    );
    let role = match role {
        Ok(value) if value["role"] == "subAccount" => value["data"]["master"]
            .as_str()
            .and_then(|m| Address::from_hex(m).ok())
            .map(|master| AccountRole::SubAccount { master }),
        Ok(value) if value["role"] == "vault" => Some(AccountRole::Unsupported(VAULT_ROLE)),
        Ok(value) if value["role"] == "agent" => Some(AccountRole::Unsupported(AGENT_ROLE)),
        Ok(_) => Some(AccountRole::Master),
        Err(_) => None,
    };
    // A sub-account has no key of its own: its master approves the agent and the fee. An account whose role
    // was not read may be one: what is not found under its own address is then not known, not refused.
    let owner = match role {
        Some(AccountRole::SubAccount { master }) => master,
        _ => user,
    };
    let agent_approved = agent_role.and_then(|read| read.ok()).and_then(|value| {
        let master = value["data"]["user"]
            .as_str()
            .unwrap_or_default()
            .to_ascii_lowercase();
        let anothers = value["role"] == "agent" && master != owner.to_hex();
        (role.is_some() || !anothers).then(|| value["role"] == "agent" && !anothers)
    });
    let fee = match (builder, fee) {
        (Some(builder), _) if owner != user => Some(read(fee_request(owner, builder)).await),
        (_, fee) => fee,
    };
    OnboardingRead {
        agent_approved,
        approved_tenths: fee
            .and_then(|read| read.ok())
            .and_then(|value| value.as_u64())
            .filter(|tenths| role.is_some() || *tenths > 0),
        role,
        mode: mode.ok().map(|value| AccountMode::from_wire(&value)),
    }
}

/// One account as the exchange reports it.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct AccountGlance {
    pub address: String,
    pub name: String,
    /// the account the desk trades for now
    pub selected: bool,
    pub account_value: Option<f64>,
    pub margin_used: Option<f64>,
    pub withdrawable: Option<f64>,
    /// open validator perps positions
    pub positions: Option<u32>,
    pub unrealized_pnl: Option<f64>,
    pub spot_usdc: Option<f64>,
    /// why the account could not be read
    pub error: Option<String>,
}

/// A sub-account of a master, from `subAccounts`.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct SubAccount {
    pub name: String,
    pub address: String,
    pub account_value: Option<f64>,
    pub spot_usdc: Option<f64>,
    /// what the account holds (the perps account and the spot USDC, see `equity_of`); `None`
    /// when the exchange did not say, never zero
    pub equity_usd: Option<f64>,
    /// what can be taken out of it now; `None` when not known
    pub withdrawable_usd: Option<f64>,
    /// already among the saved accounts of this network
    pub saved: bool,
    /// already the leader or a follower of the copy settings (the desk's API layer knows that)
    pub in_group: bool,
}

fn number(value: &Value) -> Option<f64> {
    match value {
        Value::String(text) => text.parse::<f64>().ok(),
        Value::Number(n) => n.as_f64(),
        _ => None,
    }
    .filter(|v| v.is_finite())
}

/// Equity, margin, positions and unrealized P&L from a `clearinghouseState` answer, USDC from a
/// `spotClearinghouseState` one. A missing figure stays `None`: never read as zero.
pub(super) fn glance_of(clearing: &Value, spot: &Value, glance: &mut AccountGlance) {
    let summary = &clearing["marginSummary"];
    glance.account_value = number(&summary["accountValue"]);
    glance.margin_used = number(&summary["totalMarginUsed"]);
    glance.withdrawable = number(&clearing["withdrawable"]);
    if let Some(positions) = clearing["assetPositions"].as_array() {
        let open: Vec<&Value> = positions
            .iter()
            .map(|p| &p["position"])
            .filter(|p| number(&p["szi"]).is_some_and(|size| size != 0.0))
            .collect();
        glance.positions = Some(open.len() as u32);
        glance.unrealized_pnl = Some(
            open.iter()
                .filter_map(|p| number(&p["unrealizedPnl"]))
                .sum(),
        );
    }
    glance.spot_usdc = usdc_of(spot);
}

fn usdc_of(spot: &Value) -> Option<f64> {
    spot["balances"].as_array().map(|balances| {
        balances
            .iter()
            .filter(|b| b["coin"] == "USDC")
            .filter_map(|b| number(&b["total"]))
            .sum()
    })
}

/// USDC held in spot and the part of it on hold, from a `spotClearinghouseState` answer.
fn spot_usdc_parts(spot: &Value) -> Option<(f64, f64)> {
    let balances = spot["balances"].as_array()?;
    let usdc = balances.iter().filter(|b| b["coin"] == "USDC");
    Some(usdc.fold((0.0, 0.0), |(total, hold), b| {
        (
            total + number(&b["total"]).unwrap_or(0.0),
            hold + number(&b["hold"]).unwrap_or(0.0),
        )
    }))
}

/// What an account holds and can take out, from its `clearinghouseState` and `spotClearinghouseState`
/// (`None`: that answer was not read). Both wallets count: an account whose perps wallet is empty while
/// USDC sits in spot trades unified, and its balance is the spot one. A figure no answer gave stays
/// `None`: never read as zero.
pub(super) fn equity_of(
    clearing: Option<&Value>,
    spot: Option<&Value>,
) -> (Option<f64>, Option<f64>) {
    let perps = clearing.and_then(|c| number(&c["marginSummary"]["accountValue"]));
    let perps_free = clearing.and_then(|c| number(&c["withdrawable"]));
    let spot = spot.and_then(spot_usdc_parts);
    let spot_free = spot.map(|(total, hold)| (total - hold).max(0.0));
    match (perps, spot) {
        (Some(p), Some((s, _))) if p <= 0.01 => (Some(s), spot_free),
        (Some(p), Some((s, _))) => (
            Some(p + s),
            perps_free.map(|w| w + spot_free.unwrap_or(0.0)),
        ),
        (Some(p), None) => (Some(p), perps_free),
        (None, Some((s, _))) => (Some(s), spot_free),
        (None, None) => (None, None),
    }
}

/// The sub-accounts in a `subAccounts` answer (`null` for a master without any).
pub(super) fn subs_of(answer: &Value, saved: &HashSet<String>) -> Vec<SubAccount> {
    answer
        .as_array()
        .map(|subs| {
            subs.iter()
                .filter_map(|sub| {
                    let address = sub["subAccountUser"].as_str()?.to_lowercase();
                    Address::from_hex(&address).ok()?;
                    // a state the answer does not carry is not read as an empty one, and half of the
                    // balance is no balance: both are there, or the figures are read afterwards
                    let (clearing, spot) = (&sub["clearinghouseState"], &sub["spotState"]);
                    let (equity_usd, withdrawable_usd) = match (
                        clearing["marginSummary"].is_object(),
                        spot["balances"].is_array(),
                    ) {
                        (true, true) => equity_of(Some(clearing), Some(spot)),
                        _ => (None, None),
                    };
                    Some(SubAccount {
                        name: sub["name"].as_str().unwrap_or_default().to_string(),
                        saved: saved.contains(&address),
                        in_group: false,
                        account_value: number(
                            &sub["clearinghouseState"]["marginSummary"]["accountValue"],
                        ),
                        spot_usdc: usdc_of(&sub["spotState"]),
                        equity_usd,
                        withdrawable_usd,
                        address,
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// The role in a `userRole` answer, as the desk reads it for its own account.
pub(super) fn role_of(answer: &Value) -> AccountRole {
    match answer["role"].as_str() {
        Some("subAccount") => answer["data"]["master"]
            .as_str()
            .and_then(|master| Address::from_hex(master).ok())
            .map(|master| AccountRole::SubAccount { master })
            .unwrap_or(AccountRole::Unknown),
        Some("vault") => AccountRole::Unsupported(VAULT_ROLE),
        Some("agent") => AccountRole::Unsupported(AGENT_ROLE),
        Some(_) => AccountRole::Master,
        None => AccountRole::Unknown,
    }
}

/// A role as the page reads it (the same shape as `hello.account_role`).
pub(super) fn role_view(role: AccountRole) -> Value {
    match role {
        AccountRole::Unknown => json!({ "kind": "unknown" }),
        AccountRole::Master => json!({ "kind": "master" }),
        AccountRole::SubAccount { master } => json!({ "kind": "sub", "master": master.to_hex() }),
        AccountRole::Unsupported(reason) => json!({ "kind": "unsupported", "reason": reason }),
    }
}

/// What a preview says of an address from the four answers it read (`None`: that read failed).
/// The balance is the validator perps account and spot, read for the account's mode: a figure
/// that was not read is `null`, never zero.
pub(super) fn preview_of(
    role: Option<&Value>,
    mode: Option<&Value>,
    clearing: Option<&Value>,
    spot: Option<&Value>,
) -> Value {
    let role = role.map(role_of).unwrap_or(AccountRole::Unknown);
    let mode = mode.map(AccountMode::from_wire).unwrap_or_default();
    let states: Vec<(String, Value)> = clearing
        .map(|state| vec![(String::new(), state.clone())])
        .unwrap_or_default();
    let balance = hl_core::account::aggregate(mode, &states, spot);
    let figures = match (balance.collateral_usd, balance.available_usd) {
        (Some(collateral), Some(available)) => {
            json!({ "collateral_usd": collateral, "available_usd": available })
        }
        _ => Value::Null,
    };
    json!({
        "role": role_view(role),
        "balance": figures,
        "mode_label": (mode != AccountMode::Unknown).then(|| mode.label()),
        "scope": "validator perps and spot USDC; HIP-3 dexes show once the account is the active one",
    })
}

async fn read_glance(client: &HlClient, mut glance: AccountGlance) -> AccountGlance {
    let user = glance.address.clone();
    let (clearing, spot) = futures_util::join!(
        client.info::<Value>(json!({ "type": "clearinghouseState", "user": user })),
        client.info::<Value>(json!({ "type": "spotClearinghouseState", "user": user })),
    );
    match (clearing, spot) {
        (Ok(clearing), Ok(spot)) => glance_of(&clearing, &spot, &mut glance),
        (Err(error), _) | (_, Err(error)) => glance.error = Some(error.to_string()),
    }
    glance
}

impl Core {
    /// The saved accounts of this network (the active one first when it is not saved), read
    /// concurrently; the answer comes once every read has finished or failed.
    pub(super) fn accounts_overview(&self, reply: oneshot::Sender<Result<Value, String>>) {
        let selected = self.user.map(|u| u.to_hex());
        let mut list: Vec<AccountGlance> = self
            .accounts
            .iter()
            .map(|account| AccountGlance {
                address: account.address.to_lowercase(),
                name: account.name.clone(),
                ..AccountGlance::default()
            })
            .collect();
        if let Some(active) = &selected {
            if !list.iter().any(|g| &g.address == active) {
                list.insert(
                    0,
                    AccountGlance {
                        address: active.clone(),
                        name: "Active account".into(),
                        ..AccountGlance::default()
                    },
                );
            }
        }
        let skipped = list.len().saturating_sub(OVERVIEW_MAX);
        list.truncate(OVERVIEW_MAX);
        for glance in &mut list {
            glance.selected = selected.as_deref() == Some(glance.address.as_str());
        }
        let client = self.client.clone();
        tokio::spawn(async move {
            let reads = list.into_iter().map(|glance| read_glance(&client, glance));
            let accounts = join_all(reads).await;
            let _ = reply.send(Ok(json!({
                "accounts": accounts,
                "skipped": skipped,
                "read_ms": now_ms(),
                "scope": "validator perps and spot USDC; HIP-3 dexes show for the active account",
            })));
        });
    }

    /// An address before it is saved: its role, its mode and its balance as Hyperliquid has them
    /// now (four reads at once), and whether it is among the saved accounts already. A read that
    /// failed leaves its part unknown; the answer only fails when nothing could be read at all.
    pub(super) fn account_preview(
        &self,
        address: Address,
        reply: oneshot::Sender<Result<Value, String>>,
    ) {
        let user = address.to_hex();
        let saved = self
            .accounts
            .iter()
            .find(|account| account.address.eq_ignore_ascii_case(&user))
            .map(|account| account.name.clone());
        let active = self.user.is_some_and(|active| active == address);
        let network = self.network;
        if self.offline {
            let mut answer = preview_of(None, None, None, None);
            answer["address"] = json!(user);
            answer["network"] = json!(network);
            answer["saved"] = json!(saved.is_some());
            answer["name"] = json!(saved);
            answer["active"] = json!(active);
            let _ = reply.send(Ok(answer));
            return;
        }
        let client = self.client.clone();
        let asks = self.person_asks();
        tokio::spawn(async move {
            let answer = match read_preview(&client, &user, CHECK_DEADLINE, asks).await {
                Err(problem) => Err(problem),
                Ok([role, mode, clearing, spot]) => {
                    let mut answer = preview_of(
                        role.as_ref(),
                        mode.as_ref(),
                        clearing.as_ref(),
                        spot.as_ref(),
                    );
                    answer["address"] = json!(user);
                    answer["network"] = json!(network);
                    answer["saved"] = json!(saved.is_some());
                    answer["name"] = json!(saved);
                    answer["active"] = json!(active);
                    answer["read_ms"] = json!(now_ms());
                    Ok(answer)
                }
            };
            let _ = reply.send(answer);
        });
    }

    /// The sub-accounts `master` owns, each marked when it is saved already.
    pub(super) fn sub_accounts(
        &self,
        master: Address,
        reply: oneshot::Sender<Result<Value, String>>,
    ) {
        let saved: HashSet<String> = self
            .accounts
            .iter()
            .map(|a| a.address.to_lowercase())
            .collect();
        let client = self.client.clone();
        let asks = self.person_asks();
        tokio::spawn(async move {
            let listed = client
                .info::<Value>(json!({ "type": "subAccounts", "user": master.to_hex() }))
                .await
                .map_err(|error| format!("Hyperliquid did not list the sub-accounts: {error}"));
            let answer = match listed {
                Ok(raw) => {
                    let mut subs = subs_of(&raw, &saved);
                    read_missing_balances(&client, &mut subs, CHECK_DEADLINE, asks).await;
                    Ok(json!({ "master": master.to_hex(), "sub_accounts": subs }))
                }
                Err(error) => Err(error),
            };
            let _ = reply.send(answer);
        });
    }
}

/// The balances the `subAccounts` answer did not carry, read for each sub-account at the same time,
/// every read ended by the deadline. One that fails or runs out of time leaves its figures `None`: the
/// list is never refused for it.
pub(super) async fn read_missing_balances(
    client: &HlClient,
    subs: &mut [SubAccount],
    deadline: Duration,
    asks: Asks,
) {
    let reads = subs
        .iter()
        .enumerate()
        .filter(|(_, sub)| sub.equity_usd.is_none())
        .map(|(at, sub)| {
            let user = sub.address.clone();
            async move {
                let read = |kind: &str| {
                    asked_info(
                        client,
                        json!({ "type": kind, "user": user }),
                        deadline,
                        asks,
                    )
                };
                let (clearing, spot) =
                    futures_util::join!(read("clearinghouseState"), read("spotClearinghouseState"));
                (at, clearing.ok(), spot.ok())
            }
        });
    for (at, clearing, spot) in join_all(reads).await {
        let sub = &mut subs[at];
        // the balance needs both wallets: one that did not answer leaves it unknown
        if let (Some(clearing), Some(spot)) = (&clearing, &spot) {
            (sub.equity_usd, sub.withdrawable_usd) = equity_of(Some(clearing), Some(spot));
        }
        if let Some(clearing) = &clearing {
            sub.account_value = number(&clearing["marginSummary"]["accountValue"]);
        }
        if let Some(spot) = &spot {
            sub.spot_usdc = usdc_of(spot);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_glance_reads_what_the_exchange_reports() {
        let clearing = json!({
            "marginSummary": { "accountValue": "1520.55", "totalMarginUsed": "210.5", "totalNtlPos": "2100.0", "totalRawUsd": "0" },
            "withdrawable": "1300.05",
            "assetPositions": [
                { "type": "oneWay", "position": { "coin": "BTC", "szi": "0.01", "unrealizedPnl": "12.5" } },
                { "type": "oneWay", "position": { "coin": "ETH", "szi": "-0.5", "unrealizedPnl": "-4.25" } },
                { "type": "oneWay", "position": { "coin": "SOL", "szi": "0.0", "unrealizedPnl": "0.0" } }
            ]
        });
        let spot = json!({ "balances": [
            { "coin": "USDC", "token": 0, "total": "250.75", "hold": "0.0" },
            { "coin": "HYPE", "token": 150, "total": "3.0", "hold": "0.0" }
        ] });
        let mut glance = AccountGlance::default();
        glance_of(&clearing, &spot, &mut glance);
        assert_eq!(glance.account_value, Some(1520.55));
        assert_eq!(glance.margin_used, Some(210.5));
        assert_eq!(glance.withdrawable, Some(1300.05));
        assert_eq!(glance.positions, Some(2), "a zero size is no position");
        assert_eq!(glance.unrealized_pnl, Some(8.25));
        assert_eq!(glance.spot_usdc, Some(250.75));
    }

    /// The wizard's preview: the role and the balance of an address nobody has saved yet, from
    /// the answers as the exchange gives them.
    #[test]
    fn a_preview_tells_the_role_and_the_balance() {
        let clearing = json!({
            "marginSummary": { "accountValue": "1520.55", "totalMarginUsed": "210.5" },
            "withdrawable": "1300.05",
            "assetPositions": []
        });
        let spot = json!({ "balances": [ { "coin": "USDC", "token": 0, "total": "250.75", "hold": "0.0" } ] });
        // a standard account: the perps account is the collateral
        let master = preview_of(
            Some(&json!({ "role": "user" })),
            Some(&json!("disabled")),
            Some(&clearing),
            Some(&spot),
        );
        assert_eq!(master["role"], json!({ "kind": "master" }));
        assert_eq!(master["mode_label"], "Manual");
        assert_eq!(master["balance"]["collateral_usd"], 1520.55);
        assert_eq!(master["balance"]["available_usd"], 1300.05);
        // a unified account keeps it in spot
        let unified = preview_of(
            Some(&json!({ "role": "user" })),
            Some(&json!("unifiedAccount")),
            Some(&json!({})),
            Some(&spot),
        );
        assert_eq!(unified["mode_label"], "Unified");
        assert_eq!(unified["balance"]["collateral_usd"], 250.75);
        // a sub-account names its master; a vault and an agent address are refused with a reason
        let sub = preview_of(
            Some(
                &json!({ "role": "subAccount", "data": { "master": "0x8c967e73e7b15087c42a10d344cff4c96d877f1d" } }),
            ),
            None,
            None,
            None,
        );
        assert_eq!(
            sub["role"],
            json!({ "kind": "sub", "master": "0x8c967e73e7b15087c42a10d344cff4c96d877f1d" })
        );
        assert_eq!(
            sub["balance"],
            Value::Null,
            "nothing read is not a balance of zero"
        );
        assert_eq!(sub["mode_label"], Value::Null);
        for role in ["vault", "agent"] {
            let refused = preview_of(Some(&json!({ "role": role })), None, None, None);
            assert_eq!(refused["role"]["kind"], "unsupported", "{role}");
            assert!(refused["role"]["reason"]
                .as_str()
                .is_some_and(|r| !r.is_empty()));
        }
        // an address the exchange has never seen is a (fresh) master; no answer is "unknown"
        assert_eq!(
            preview_of(Some(&json!({ "role": "missing" })), None, None, None)["role"]["kind"],
            "master"
        );
        assert_eq!(
            preview_of(None, None, None, None)["role"]["kind"],
            "unknown"
        );
    }

    #[test]
    fn a_missing_figure_is_never_read_as_zero() {
        let mut glance = AccountGlance::default();
        glance_of(&json!({}), &json!({}), &mut glance);
        assert_eq!(glance, AccountGlance::default());
    }

    #[test]
    fn sub_accounts_are_listed_and_marked_when_saved() {
        let answer = json!([
            {
                "name": "Scalps",
                "subAccountUser": "0x035605FC2F24D65300227189025E90A0D947F16C",
                "master": "0x8c967e73e7b15087c42a10d344cff4c96d877f1d",
                "clearinghouseState": { "marginSummary": { "accountValue": "29.78" } },
                "spotState": { "balances": [ { "coin": "USDC", "total": "0.22" } ] }
            },
            { "name": "Broken", "subAccountUser": "not an address" },
            {
                "name": "Carry",
                "subAccountUser": "0x1111111111111111111111111111111111111111",
                "clearinghouseState": {},
                "spotState": {}
            }
        ]);
        let saved: HashSet<String> = ["0x1111111111111111111111111111111111111111".to_string()]
            .into_iter()
            .collect();
        let subs = subs_of(&answer, &saved);
        assert_eq!(subs.len(), 2, "an entry without an address is left out");
        assert_eq!(
            subs[0].address,
            "0x035605fc2f24d65300227189025e90a0d947f16c"
        );
        assert_eq!(subs[0].name, "Scalps");
        assert_eq!(subs[0].account_value, Some(29.78));
        assert_eq!(subs[0].spot_usdc, Some(0.22));
        assert!(!subs[0].saved);
        assert!(subs[1].saved);
        assert_eq!(subs[1].account_value, None);
        assert!(
            subs_of(&Value::Null, &saved).is_empty(),
            "a master without sub-accounts"
        );
    }

    /// A stand-in for Hyperliquid's `/info` that answers the types in `answers` and holds every
    /// other request open without a word (an accepted connection that never gets a reply).
    fn silent_exchange(answers: &'static [(&'static str, &'static str)]) -> HlClient {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            while let Ok((mut stream, _)) = listener.accept() {
                std::thread::spawn(move || {
                    let mut request = Vec::new();
                    let mut chunk = [0u8; 2048];
                    // the body follows the headers; one read of a small request has both
                    while !request.windows(4).any(|w| w == b"\r\n\r\n") || request.len() < 200 {
                        match stream.read(&mut chunk) {
                            Ok(0) | Err(_) => return,
                            Ok(n) => request.extend_from_slice(&chunk[..n]),
                        }
                        if request.len() > 200 && request.ends_with(b"}") {
                            break;
                        }
                    }
                    let text = String::from_utf8_lossy(&request).to_string();
                    for (kind, body) in answers {
                        if text.contains(&format!("\"type\":\"{kind}\"")) {
                            let _ = stream.write_all(
                                format!(
                                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                    body.len()
                                )
                                .as_bytes(),
                            );
                            return;
                        }
                    }
                    // never answered: the connection stays open for a minute
                    std::thread::sleep(Duration::from_secs(60));
                });
            }
        });
        HlClient::with_test_endpoint(Network::Testnet, &url).unwrap()
    }

    const WALLET: &str = "0x00000000000000000000000000000000000000a1";

    #[test]
    fn what_a_person_waits_for_is_bounded_to_five_seconds() {
        assert!(CHECK_DEADLINE <= Duration::from_secs(5));
        let text = check_timeout_message(CHECK_DEADLINE);
        assert!(text.contains("did not answer within 5 seconds"), "{text}");
        assert!(text.contains("not rejected"), "{text}");
        assert!(text.contains("Retry"), "{text}");
    }

    /// The address check against an exchange that accepts and never answers: it ends at the
    /// deadline with the human message, once for all four reads (not four times over).
    #[tokio::test]
    async fn a_silent_exchange_ends_the_address_check_at_the_deadline() {
        let client = silent_exchange(&[]);
        let started = Instant::now();
        let deadline = Duration::from_millis(400);
        let error = read_preview(&client, WALLET, deadline, Asks::Person)
            .await
            .unwrap_err();
        let took = started.elapsed();
        // (the upper bound is a fuse: an exchange that never answers must not keep the check past its deadline by seconds)
        assert!(
            took >= deadline && took < crate::test_timing::fuse_secs(3),
            "{took:?}"
        );
        assert_eq!(error, check_timeout_message(deadline));
        assert!(
            error.contains("not rejected") && error.contains("Retry"),
            "{error}"
        );
    }

    /// One read that came back is shown; the ones that did not are unknown, never zero.
    #[tokio::test]
    async fn a_slow_part_of_the_check_does_not_hide_the_answered_part() {
        let client = silent_exchange(&[("userRole", "{\"role\":\"user\"}")]);
        let started = Instant::now();
        let [role, mode, clearing, spot] =
            read_preview(&client, WALLET, Duration::from_millis(500), Asks::Person)
                .await
                .expect("the role came back");
        assert!(started.elapsed() < crate::test_timing::fuse_secs(3));
        assert_eq!(role, Some(json!({ "role": "user" })));
        assert!(mode.is_none() && clearing.is_none() && spot.is_none());
        let shown = preview_of(role.as_ref(), None, None, None);
        assert_eq!(shown["role"], json!({ "kind": "master" }));
        assert_eq!(shown["balance"], Value::Null);
    }

    /// A refusal is not a timeout: the exchange's own words are passed on.
    #[tokio::test]
    async fn a_refused_connection_is_not_told_as_a_timeout() {
        // a port nobody listens on
        let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", closed.local_addr().unwrap());
        drop(closed);
        let client = HlClient::with_test_endpoint(Network::Testnet, &url).unwrap();
        let error = read_preview(&client, WALLET, Duration::from_secs(3), Asks::Person)
            .await
            .unwrap_err();
        assert!(
            error.starts_with(&format!("Hyperliquid did not answer for {WALLET}:")),
            "{error}"
        );
        assert!(!error.contains("Retry"), "{error}");
    }

    /// The wallet's "Checking" waits for the role: the onboarding reads go out together, so a
    /// stalled exchange costs one deadline, not one per read.
    #[tokio::test]
    async fn the_onboarding_reads_run_together_and_end_at_the_deadline() {
        let client = silent_exchange(&[]);
        let (user, agent, builder) = (
            Address::from_hex(WALLET).unwrap(),
            Address::from_hex("0x00000000000000000000000000000000000000b2").unwrap(),
            Address::from_hex("0x00000000000000000000000000000000000000c3").unwrap(),
        );
        let started = Instant::now();
        // one second: together they end at it, one after the other they would end at four, and the
        // bound between them (two and a half) leaves a hot machine a second and a half either way
        let deadline = Duration::from_secs(1);
        let read = read_onboarding(
            &client,
            user,
            Some(agent),
            Some(builder),
            deadline,
            Asks::Person,
        )
        .await;
        let took = started.elapsed();
        assert_eq!(read, OnboardingRead::default());
        assert!(took >= deadline, "{took:?}");
        assert!(
            took < deadline * 5 / 2,
            "the four reads ran one after the other: {took:?}"
        );
    }

    /// Whose sub-account it is did not come in time. The agent is approved by the master: nobody knows
    /// yet that it is the master's, and "not approved" (LIVE closed) must not be made of it. Nor is the
    /// fee of the account itself its master's.
    #[tokio::test]
    async fn a_role_that_was_not_read_does_not_make_the_agent_unapproved() {
        let client = silent_exchange(&[
            (
                "userRole\",\"user\":\"0x00000000000000000000000000000000000000b2",
                "{\"role\":\"agent\",\"data\":{\"user\":\"0x00000000000000000000000000000000000000d4\"}}",
            ),
            ("maxBuilderFee", "0"),
            ("userAbstraction", "\"unifiedAccount\""),
        ]);
        let of = |address: &str| Address::from_hex(address).unwrap();
        let read = read_onboarding(
            &client,
            of(WALLET),
            Some(of("0x00000000000000000000000000000000000000b2")),
            Some(of("0x00000000000000000000000000000000000000c3")),
            Duration::from_secs(1),
            Asks::Person,
        )
        .await;
        assert_eq!(read.role, None);
        assert_eq!(read.agent_approved, None);
        assert_eq!(read.approved_tenths, None);
    }

    #[tokio::test]
    async fn the_onboarding_keeps_what_was_read_and_asks_the_master_about_the_fee() {
        let master = "0x00000000000000000000000000000000000000d4";
        let client = silent_exchange(&[
            ("userRole", "{\"role\":\"subAccount\",\"data\":{\"master\":\"0x00000000000000000000000000000000000000d4\"}}"),
            ("maxBuilderFee", "50"),
            ("userAbstraction", "\"unifiedAccount\""),
        ]);
        let (user, agent, builder) = (
            Address::from_hex(WALLET).unwrap(),
            Address::from_hex("0x00000000000000000000000000000000000000b2").unwrap(),
            Address::from_hex("0x00000000000000000000000000000000000000c3").unwrap(),
        );
        let read = read_onboarding(
            &client,
            user,
            Some(agent),
            Some(builder),
            Duration::from_millis(500),
            Asks::Person,
        )
        .await;
        assert_eq!(
            read.role,
            Some(AccountRole::SubAccount {
                master: Address::from_hex(master).unwrap()
            })
        );
        assert_eq!(
            read.approved_tenths,
            Some(50),
            "the fee read for the master"
        );
        assert_eq!(
            read.mode,
            Some(AccountMode::from_wire(&json!("unifiedAccount")))
        );
        // the stand-in answers the agent's role read with the same sub-account answer: it is no
        // agent of the master, which is a read answer ("not approved"), not an unknown
        assert_eq!(read.agent_approved, Some(false));
    }

    // ---- the balances of a master's sub-accounts ----

    fn clearing(value: &str, withdrawable: &str) -> Value {
        json!({ "marginSummary": { "accountValue": value }, "withdrawable": withdrawable })
    }

    fn spot_of(total: &str, hold: &str) -> Value {
        json!({ "balances": [{ "coin": "USDC", "total": total, "hold": hold }, { "coin": "HYPE", "total": "9.0", "hold": "0.0" }] })
    }

    #[test]
    fn equity_counts_both_wallets_and_a_unified_balance_once() {
        // a standard account: the perps wallet and the spot USDC are both the account's
        let (equity, free) = equity_of(
            Some(&clearing("120.5", "100.0")),
            Some(&spot_of("30.0", "5.0")),
        );
        assert_eq!((equity, free), (Some(150.5), Some(125.0)));
        // a unified account: the perps wallet is empty and the balance sits in spot, what is on hold is not free
        let (equity, free) = equity_of(
            Some(&clearing("0.0", "0.0")),
            Some(&spot_of("300.0", "50.0")),
        );
        assert_eq!((equity, free), (Some(300.0), Some(250.0)));
        // only the part that was read: its figure, and the free amount only when it is known
        assert_eq!(
            equity_of(Some(&clearing("42.0", "40.0")), None),
            (Some(42.0), Some(40.0))
        );
        assert_eq!(
            equity_of(
                Some(&json!({ "marginSummary": { "accountValue": "42.0" } })),
                None
            ),
            (Some(42.0), None)
        );
        assert_eq!(
            equity_of(None, Some(&spot_of("7.5", "0.0"))),
            (Some(7.5), Some(7.5))
        );
        // nothing read: unknown, never zero
        assert_eq!(equity_of(None, None), (None, None));
        assert_eq!(equity_of(Some(&json!({})), Some(&json!({}))), (None, None));
        // an account that holds no USDC at all is zero, not unknown, when both answers say so
        assert_eq!(
            equity_of(
                Some(&clearing("0.0", "0.0")),
                Some(&json!({ "balances": [] }))
            ),
            (Some(0.0), Some(0.0))
        );
    }

    #[test]
    fn a_sub_account_carries_its_equity_when_the_answer_has_both_states_and_none_when_it_lacks_one()
    {
        let answer = json!([
            { "name": "Whole", "subAccountUser": "0x00000000000000000000000000000000000000b1",
              "clearinghouseState": clearing("100.0", "80.0"), "spotState": spot_of("20.0", "0.0") },
            { "name": "Half", "subAccountUser": "0x00000000000000000000000000000000000000b2",
              "clearinghouseState": clearing("100.0", "80.0"), "spotState": {} },
            { "name": "Bare", "subAccountUser": "0x00000000000000000000000000000000000000b3" },
        ]);
        let subs = subs_of(&answer, &HashSet::new());
        assert_eq!(subs.len(), 3);
        assert_eq!(
            (subs[0].equity_usd, subs[0].withdrawable_usd),
            (Some(120.0), Some(100.0))
        );
        assert_eq!(
            (subs[1].equity_usd, subs[1].withdrawable_usd),
            (None, None),
            "half of a balance is no balance"
        );
        assert_eq!(
            subs[1].account_value,
            Some(100.0),
            "the figure it did carry stays"
        );
        assert_eq!((subs[2].equity_usd, subs[2].withdrawable_usd), (None, None));
        assert!(subs.iter().all(|s| !s.in_group && !s.saved));
    }

    /// The answer keeps the sub-accounts the exchange listed with a balance, and reads the others one
    /// by one at the same time, each ended by the deadline: the one that never answers is null.
    #[tokio::test]
    async fn a_balance_that_never_comes_ends_at_the_deadline_and_the_list_is_whole() {
        let client = silent_exchange(&[
            (
                "clearinghouseState",
                r#"{"marginSummary":{"accountValue":"55.0"},"withdrawable":"50.0","assetPositions":[]}"#,
            ),
            (
                "spotClearinghouseState",
                r#"{"balances":[{"coin":"USDC","total":"5.0","hold":"0.0"}]}"#,
            ),
        ]);
        let sub = |address: &str, equity: Option<f64>| SubAccount {
            name: address.to_string(),
            address: address.to_string(),
            account_value: None,
            spot_usdc: None,
            equity_usd: equity,
            withdrawable_usd: equity,
            saved: false,
            in_group: false,
        };
        let mut subs = vec![
            sub(WALLET, None),
            sub("0x00000000000000000000000000000000000000a2", Some(9.0)),
        ];
        let started = Instant::now();
        read_missing_balances(&client, &mut subs, Duration::from_millis(800), Asks::Person).await;
        assert!(
            started.elapsed() < crate::test_timing::fuse_secs(3),
            "{:?}",
            started.elapsed()
        );
        assert_eq!(
            (subs[0].equity_usd, subs[0].withdrawable_usd),
            (Some(60.0), Some(55.0)),
            "read: perps 55 and spot 5"
        );
        assert_eq!(subs[0].account_value, Some(55.0));
        assert_eq!(
            subs[1].equity_usd,
            Some(9.0),
            "one that was listed with its balance is not read again"
        );
        // the exchange that answers nothing leaves the figures unknown and the list as it was
        let silent = silent_exchange(&[]);
        let mut subs = vec![sub(WALLET, None)];
        let started = Instant::now();
        read_missing_balances(&silent, &mut subs, Duration::from_millis(400), Asks::Person).await;
        let took = started.elapsed();
        assert!(
            took >= Duration::from_millis(400) && took < crate::test_timing::fuse_secs(3),
            "{took:?}"
        );
        assert_eq!((subs[0].equity_usd, subs[0].withdrawable_usd), (None, None));
        // the two reads of one sub-account (and of all of them) run together: two silent ones take one deadline
        let mut many = vec![
            sub(WALLET, None),
            sub("0x00000000000000000000000000000000000000a3", None),
            sub("0x00000000000000000000000000000000000000a4", None),
        ];
        let started = Instant::now();
        // (one second: together they end at it, one after the other at three; the bound between
        // them leaves a hot machine a second either way)
        read_missing_balances(&silent, &mut many, Duration::from_secs(1), Asks::Person).await;
        assert!(
            started.elapsed() < Duration::from_millis(2_000),
            "in parallel: {:?}",
            started.elapsed()
        );
    }
}
