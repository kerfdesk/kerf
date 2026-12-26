// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A master's sub-accounts against the mock exchange over real sockets: the list with each one's
//! balance (the ones the exchange lists whole, the ones read one by one in parallel, the one that
//! cannot be read, which is null and never fails the list), and a master with none.

use super::mock_chaos_tests::{desk_on_prepared, stop};
use super::*;
use crate::mock_exchange::{MockExchange, MockSub, PERP_COIN};

const ONE: &str = "0x00000000000000000000000000000000000000b1";
const TWO: &str = "0x00000000000000000000000000000000000000b2";
const THREE: &str = "0x00000000000000000000000000000000000000b3";

fn sub(address: &str, name: &str, perps: &str, spot: &str, embedded: bool) -> MockSub {
    MockSub {
        address: address.into(),
        name: name.into(),
        perps: perps.into(),
        spot: spot.into(),
        embedded,
    }
}

fn prepared(mock: &MockExchange) {
    mock.set_sub_accounts(
        &mock.user(),
        vec![
            sub(ONE, "Scalps", "120.5", "10.0", true),
            sub(TWO, "Hedge", "0.0", "300.0", false),
            sub(THREE, "Broken", "5.0", "5.0", false),
        ],
    );
    // one balance that cannot be read
    mock.fail_info("clearinghouseState", Some(THREE), 500, 20);
}

fn by_address<'a>(answer: &'a Value, address: &str) -> &'a Value {
    answer["sub_accounts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["address"] == address)
        .unwrap_or_else(|| panic!("no sub-account {address}: {answer}"))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_list_has_each_balance_and_a_balance_that_cannot_be_read_is_null() {
    let (mock, desk) = desk_on_prepared(&[PERP_COIN], prepared).await;
    let master = Address::from_hex(&mock.user()).unwrap();
    // one of them is a saved account of the desk already
    desk.handle
        .request(ApiRequest::SetAccounts(vec![crate::config::SavedAccount {
            name: "Scalps".into(),
            address: ONE.into(),
        }]))
        .await
        .unwrap();
    let answer = desk
        .handle
        .request(ApiRequest::SubAccounts { master })
        .await
        .expect("a sub-account that cannot be read does not fail the list");
    assert_eq!(
        answer["master"].as_str().map(str::to_lowercase),
        Some(mock.user())
    );
    assert_eq!(
        answer["sub_accounts"].as_array().unwrap().len(),
        3,
        "{answer}"
    );
    // every sub-account has the contract's fields
    for row in answer["sub_accounts"].as_array().unwrap() {
        for key in [
            "address",
            "name",
            "equity_usd",
            "withdrawable_usd",
            "saved",
            "in_group",
        ] {
            assert!(row.get(key).is_some(), "{key} in {row}");
        }
        assert_eq!(
            row["in_group"], false,
            "the API layer marks the group, the core does not know it"
        );
    }
    // listed with its balance: the perps wallet and the spot USDC
    let whole = by_address(&answer, ONE);
    assert_eq!(
        (whole["name"].as_str(), whole["saved"].as_bool()),
        (Some("Scalps"), Some(true))
    );
    assert_eq!(
        (
            whole["equity_usd"].as_f64(),
            whole["withdrawable_usd"].as_f64()
        ),
        (Some(130.5), Some(130.5))
    );
    // listed bare: its balance read for it, a unified account's from spot
    let read = by_address(&answer, TWO);
    assert_eq!(read["saved"], false);
    assert_eq!(
        (
            read["equity_usd"].as_f64(),
            read["withdrawable_usd"].as_f64()
        ),
        (Some(300.0), Some(300.0))
    );
    // the one whose clearing state the exchange refused: unknown, not zero, and the others are there
    let broken = by_address(&answer, THREE);
    assert_eq!(
        (
            broken["equity_usd"].clone(),
            broken["withdrawable_usd"].clone()
        ),
        (Value::Null, Value::Null)
    );
    assert_eq!(broken["name"], "Broken");
    // the balances were asked for the two that were listed bare, and not for the one that was listed whole
    let coverage = mock.coverage();
    assert_eq!(
        coverage.info_users.get(ONE).copied().unwrap_or(0),
        0,
        "{coverage:?}"
    );
    assert!(coverage.info_users.get(TWO).copied().unwrap_or(0) >= 2);
    mock.heal_info();
    stop(desk).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_master_without_sub_accounts_has_an_empty_list() {
    let (mock, desk) = desk_on_prepared(&[PERP_COIN], |_| {}).await;
    let master = Address::from_hex(&mock.user()).unwrap();
    let answer = desk
        .handle
        .request(ApiRequest::SubAccounts { master })
        .await
        .unwrap();
    assert_eq!(answer["sub_accounts"], json!([]), "{answer}");
    stop(desk).await;
}
