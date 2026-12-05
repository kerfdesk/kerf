//! Wire shapes of the exchange actions we send.
//!
//! Field order is part of the protocol: the action is hashed as MessagePack, where maps are
//! ordered, so every struct declares its fields in the same order as the official SDK. Optional
//! fields must be absent (not `null`, not `false`) when unset.

use crate::px;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use std::fmt;

/// Time in force of a limit order.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Tif {
    /// Add Liquidity Only (post-only): rejected instead of matching immediately.
    Alo,
    /// Immediate Or Cancel: the unfilled remainder is canceled.
    Ioc,
    /// Good Till Canceled.
    Gtc,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Tpsl {
    Tp,
    Sl,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum OrderTypeWire {
    Limit {
        tif: Tif,
    },
    #[serde(rename_all = "camelCase")]
    Trigger {
        is_market: bool,
        trigger_px: String,
        tpsl: Tpsl,
    },
}

/// A 16-byte client order id.
#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Cloid(pub [u8; 16]);

impl Cloid {
    pub fn to_hex(&self) -> String {
        format!("0x{}", hex::encode(self.0))
    }

    pub fn from_hex(s: &str) -> Option<Self> {
        let raw = s.strip_prefix("0x").unwrap_or(s);
        let bytes = hex::decode(raw).ok()?;
        Some(Cloid(bytes.try_into().ok()?))
    }
}

impl fmt::Debug for Cloid {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_hex())
    }
}

impl fmt::Display for Cloid {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_hex())
    }
}

/// One order as it appears inside `order` and `batchModify` actions.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct OrderWire {
    /// asset id (see [`crate::hip3::asset_id`])
    pub a: u32,
    /// is buy
    pub b: bool,
    /// limit price
    pub p: String,
    /// size
    pub s: String,
    /// reduce only
    pub r: bool,
    /// order type
    pub t: OrderTypeWire,
    /// client order id
    #[serde(skip_serializing_if = "Option::is_none")]
    pub c: Option<String>,
}

impl OrderWire {
    pub fn limit(
        asset: u32,
        is_buy: bool,
        px: Decimal,
        sz: Decimal,
        tif: Tif,
        reduce_only: bool,
        cloid: Option<Cloid>,
    ) -> Self {
        OrderWire {
            a: asset,
            b: is_buy,
            p: px::wire(px),
            s: px::wire(sz),
            r: reduce_only,
            t: OrderTypeWire::Limit { tif },
            c: cloid.map(|c| c.to_hex()),
        }
    }

    /// A trigger order (stop-loss / take-profit): rests until the mark price crosses
    /// `trigger_px`, then executes as a market order (`is_market`) bounded by `limit_px`, or as a
    /// limit order at `limit_px`.
    #[allow(clippy::too_many_arguments)]
    pub fn trigger(
        asset: u32,
        is_buy: bool,
        limit_px: Decimal,
        sz: Decimal,
        reduce_only: bool,
        trigger_px: Decimal,
        is_market: bool,
        tpsl: Tpsl,
        cloid: Option<Cloid>,
    ) -> Self {
        OrderWire {
            a: asset,
            b: is_buy,
            p: px::wire(limit_px),
            s: px::wire(sz),
            r: reduce_only,
            t: OrderTypeWire::Trigger {
                is_market,
                trigger_px: px::wire(trigger_px),
                tpsl,
            },
            c: cloid.map(|c| c.to_hex()),
        }
    }
}

/// The builder code attached to an `order` action. Constructed only by [`crate::builder`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BuilderWire {
    /// builder address, lowercase
    pub b: String,
    /// fee in tenths of a basis point (10 = 1 bp = 0.01%)
    pub f: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Grouping {
    Na,
    NormalTpsl,
    PositionTpsl,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(untagged)]
pub enum OidOrCloid {
    Oid(u64),
    Cloid(String),
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ModifyWire {
    pub oid: OidOrCloid,
    pub order: OrderWire,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CancelWire {
    /// asset id
    pub a: u32,
    /// order id
    pub o: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CancelByCloidWire {
    pub asset: u32,
    pub cloid: String,
}

/// An L1 action, signed with [`crate::signing::sign_l1_action`].
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Action {
    Order {
        orders: Vec<OrderWire>,
        grouping: Grouping,
        #[serde(skip_serializing_if = "Option::is_none")]
        builder: Option<BuilderWire>,
    },
    /// Atomic cancel-and-replace. The protocol has no builder field on this action.
    BatchModify {
        modifies: Vec<ModifyWire>,
    },
    /// `batchModify` with `always_place` (`"a": true`): the replacement is placed even if the
    /// cancel fails, and it may be executable (IOC / crossing GTC). Only `verify-builder` uses it.
    /// Never send `"a": false`; plain [`Action::BatchModify`] covers that case.
    #[serde(rename = "batchModify")]
    BatchModifyAlwaysPlace {
        modifies: Vec<ModifyWire>,
        a: bool,
    },
    Cancel {
        cancels: Vec<CancelWire>,
    },
    CancelByCloid {
        cancels: Vec<CancelByCloidWire>,
    },
    // Open question: whether scheduleCancel leaves trigger orders alone (it needs $1M of volume
    // to try); KERF assumes it does not.
    /// Dead man's switch: cancel all orders at `time` (ms); `None` clears it.
    ScheduleCancel {
        #[serde(skip_serializing_if = "Option::is_none")]
        time: Option<u64>,
    },
    /// Leverage and margin mode of one market: `{"type", "asset", "isCross", "leverage"}`, in the
    /// SDK's field order. No builder field, since it places no order.
    #[serde(rename_all = "camelCase")]
    UpdateLeverage {
        asset: u32,
        is_cross: bool,
        leverage: u32,
    },
    /// Binds a referral code to the account: `{"type":"setReferrer","code":"KERF"}`. Places no
    /// order, so there is no builder field. The desk sends it only on the person's click, and
    /// only the code KERF.
    SetReferrer {
        code: String,
    },
}

impl Action {
    pub fn kind(&self) -> &'static str {
        match self {
            Action::Order { .. } => "order",
            Action::BatchModify { .. } | Action::BatchModifyAlwaysPlace { .. } => "batchModify",
            Action::Cancel { .. } => "cancel",
            Action::CancelByCloid { .. } => "cancelByCloid",
            Action::ScheduleCancel { .. } => "scheduleCancel",
            Action::UpdateLeverage { .. } => "updateLeverage",
            Action::SetReferrer { .. } => "setReferrer",
        }
    }

    /// Number of elements, which is what address-based rate limits count.
    pub fn batch_len(&self) -> usize {
        match self {
            Action::Order { orders, .. } => orders.len(),
            Action::BatchModify { modifies } | Action::BatchModifyAlwaysPlace { modifies, .. } => {
                modifies.len()
            }
            Action::Cancel { cancels } => cancels.len(),
            Action::CancelByCloid { cancels } => cancels.len(),
            Action::ScheduleCancel { .. }
            | Action::UpdateLeverage { .. }
            | Action::SetReferrer { .. } => 1,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::signing::tests::{assert_sig, TEST_KEY};
    use crate::signing::{action_hash, sign_l1_action, Wallet};
    use crate::Network;
    use std::str::FromStr;

    fn d(s: &str) -> Decimal {
        Decimal::from_str(s).unwrap()
    }

    fn order_action(order: OrderWire) -> Action {
        Action::Order {
            orders: vec![order],
            grouping: Grouping::Na,
            builder: None,
        }
    }

    /// `test_phantom_agent_creation_matches_production`
    #[test]
    fn action_hash_matches_production() {
        let order = OrderWire::limit(4, true, d("1670.1"), d("0.0147"), Tif::Ioc, false, None);
        let hash = action_hash(&order_action(order), None, 1677777606040, None).unwrap();
        assert_eq!(
            hex::encode(hash),
            "0fcbeda5ae3c4950a548021552a4fea2226858c4453571bf3f24ba017eac2908"
        );
    }

    /// `test_l1_action_signing_order_matches`
    #[test]
    fn order_signature_matches_python_sdk() {
        let wallet = Wallet::from_hex(TEST_KEY).unwrap();
        let action = order_action(OrderWire::limit(
            1,
            true,
            d("100"),
            d("100"),
            Tif::Gtc,
            false,
            None,
        ));
        let mainnet = sign_l1_action(&wallet, &action, None, 0, None, Network::Mainnet).unwrap();
        assert_sig(
            &mainnet,
            "0xd65369825a9df5d80099e513cce430311d7d26ddf477f5b3a33d2806b100d78e",
            "0x2b54116ff64054968aa237c20ca9ff68000f977c93289157748a3162b6ea940e",
            28,
        );
        let testnet = sign_l1_action(&wallet, &action, None, 0, None, Network::Testnet).unwrap();
        assert_sig(
            &testnet,
            "0x82b2ba28e76b3d761093aaded1b1cdad4960b3af30212b343fb2e6cdfa4e3d54",
            "0x6b53878fc99d26047f4d7e8c90eb98955a109f44209163f52d8dc4278cbbd9f5",
            27,
        );
    }

    /// `test_l1_action_signing_order_with_cloid_matches`
    #[test]
    fn order_with_cloid_signature_matches_python_sdk() {
        let wallet = Wallet::from_hex(TEST_KEY).unwrap();
        let cloid = Cloid::from_hex("0x00000000000000000000000000000001").unwrap();
        let action = order_action(OrderWire::limit(
            1,
            true,
            d("100"),
            d("100"),
            Tif::Gtc,
            false,
            Some(cloid),
        ));
        let mainnet = sign_l1_action(&wallet, &action, None, 0, None, Network::Mainnet).unwrap();
        assert_sig(
            &mainnet,
            "0x41ae18e8239a56cacbc5dad94d45d0b747e5da11ad564077fcac71277a946e3",
            "0x3c61f667e747404fe7eea8f90ab0e76cc12ce60270438b2058324681a00116da",
            27,
        );
        let testnet = sign_l1_action(&wallet, &action, None, 0, None, Network::Testnet).unwrap();
        assert_sig(
            &testnet,
            "0xeba0664bed2676fc4e5a743bf89e5c7501aa6d870bdb9446e122c9466c5cd16d",
            "0x7f3e74825c9114bc59086f1eebea2928c190fdfbfde144827cb02b85bbe90988",
            28,
        );
    }

    /// `test_l1_action_signing_tpsl_order_matches` - the exchange stop's wire format.
    #[test]
    fn trigger_order_signature_matches_python_sdk() {
        let wallet = Wallet::from_hex(TEST_KEY).unwrap();
        let order = OrderWire::trigger(
            1,
            true,
            d("100"),
            d("100"),
            false,
            d("103"),
            true,
            Tpsl::Sl,
            None,
        );
        assert_eq!(
            order,
            OrderWire {
                a: 1,
                b: true,
                p: "100".into(),
                s: "100".into(),
                r: false,
                t: OrderTypeWire::Trigger {
                    is_market: true,
                    trigger_px: "103".into(),
                    tpsl: Tpsl::Sl
                },
                c: None,
            }
        );
        let action = order_action(order);
        let mainnet = sign_l1_action(&wallet, &action, None, 0, None, Network::Mainnet).unwrap();
        assert_sig(
            &mainnet,
            "0x98343f2b5ae8e26bb2587daad3863bc70d8792b09af1841b6fdd530a2065a3f9",
            "0x6b5bb6bb0633b710aa22b721dd9dee6d083646a5f8e581a20b545be6c1feb405",
            27,
        );
        let testnet = sign_l1_action(&wallet, &action, None, 0, None, Network::Testnet).unwrap();
        assert_sig(
            &testnet,
            "0x971c554d917c44e0e1b6cc45d8f9404f32172a9d3b3566262347d0302896a2e4",
            "0x206257b104788f80450f8e786c329daa589aa0b32ba96948201ae556d5637eac",
            28,
        );
    }

    #[test]
    fn json_shapes_match_the_documented_wire_format() {
        let order = OrderWire::limit(
            110002,
            true,
            d("141.640"),
            d("7.0650"),
            Tif::Alo,
            false,
            None,
        );
        let action = Action::Order {
            orders: vec![order.clone()],
            grouping: Grouping::Na,
            builder: Some(BuilderWire {
                b: "0x00000000000000000000000000000000000000aa".into(),
                f: 10,
            }),
        };
        assert_eq!(
            serde_json::to_string(&action).unwrap(),
            r#"{"type":"order","orders":[{"a":110002,"b":true,"p":"141.64","s":"7.065","r":false,"t":{"limit":{"tif":"Alo"}}}],"grouping":"na","builder":{"b":"0x00000000000000000000000000000000000000aa","f":10}}"#
        );

        let modify = Action::BatchModify {
            modifies: vec![ModifyWire {
                oid: OidOrCloid::Oid(77738308),
                order,
            }],
        };
        assert_eq!(
            serde_json::to_string(&modify).unwrap(),
            r#"{"type":"batchModify","modifies":[{"oid":77738308,"order":{"a":110002,"b":true,"p":"141.64","s":"7.065","r":false,"t":{"limit":{"tif":"Alo"}}}}]}"#
        );

        let always = Action::BatchModifyAlwaysPlace {
            modifies: vec![ModifyWire {
                oid: OidOrCloid::Oid(9),
                order: OrderWire::limit(1, true, d("2001"), d("0.01"), Tif::Ioc, false, None),
            }],
            a: true,
        };
        assert_eq!(
            serde_json::to_string(&always).unwrap(),
            r#"{"type":"batchModify","modifies":[{"oid":9,"order":{"a":1,"b":true,"p":"2001","s":"0.01","r":false,"t":{"limit":{"tif":"Ioc"}}}}],"a":true}"#
        );

        let cancel = Action::Cancel {
            cancels: vec![CancelWire { a: 0, o: 5 }],
        };
        assert_eq!(
            serde_json::to_string(&cancel).unwrap(),
            r#"{"type":"cancel","cancels":[{"a":0,"o":5}]}"#
        );

        // Exchange stop: reduce-only market trigger, as in the documented TP/SL example.
        let cloid = Cloid::from_hex("0xed6e0700000000070000000000000001").unwrap();
        let stop = Action::Order {
            orders: vec![OrderWire::trigger(
                110002,
                false,
                d("112.89"),
                d("1.5"),
                true,
                d("125.440"),
                true,
                Tpsl::Sl,
                Some(cloid),
            )],
            grouping: Grouping::Na,
            builder: None,
        };
        assert_eq!(
            serde_json::to_string(&stop).unwrap(),
            r#"{"type":"order","orders":[{"a":110002,"b":false,"p":"112.89","s":"1.5","r":true,"t":{"trigger":{"isMarket":true,"triggerPx":"125.44","tpsl":"sl"}},"c":"0xed6e0700000000070000000000000001"}],"grouping":"na"}"#
        );
        let by_cloid = Action::CancelByCloid {
            cancels: vec![CancelByCloidWire {
                asset: 110002,
                cloid: cloid.to_hex(),
            }],
        };
        assert_eq!(
            serde_json::to_string(&by_cloid).unwrap(),
            r#"{"type":"cancelByCloid","cancels":[{"asset":110002,"cloid":"0xed6e0700000000070000000000000001"}]}"#
        );

        let clear = Action::ScheduleCancel { time: None };
        assert_eq!(
            serde_json::to_string(&clear).unwrap(),
            r#"{"type":"scheduleCancel"}"#
        );
    }

    /// `test_schedule_cancel_action`: the dead man's switch, with and without a time.
    #[test]
    fn schedule_cancel_signature_matches_python_sdk() {
        let wallet = Wallet::from_hex(TEST_KEY).unwrap();
        let clear = Action::ScheduleCancel { time: None };
        let mainnet = sign_l1_action(&wallet, &clear, None, 0, None, Network::Mainnet).unwrap();
        assert_sig(
            &mainnet,
            "0x6cdfb286702f5917e76cd9b3b8bf678fcc49aec194c02a73e6d4f16891195df9",
            "0x6557ac307fa05d25b8d61f21fb8a938e703b3d9bf575f6717ba21ec61261b2a0",
            27,
        );
        let testnet = sign_l1_action(&wallet, &clear, None, 0, None, Network::Testnet).unwrap();
        assert_sig(
            &testnet,
            "0xc75bb195c3f6a4e06b7d395acc20bbb224f6d23ccff7c6a26d327304e6efaeed",
            "0x342f8ede109a29f2c0723bd5efb9e9100e3bbb493f8fb5164ee3d385908233df",
            28,
        );
        let armed = Action::ScheduleCancel {
            time: Some(123456789),
        };
        let mainnet = sign_l1_action(&wallet, &armed, None, 0, None, Network::Mainnet).unwrap();
        assert_sig(
            &mainnet,
            "0x609cb20c737945d070716dcc696ba030e9976fcf5edad87afa7d877493109d55",
            "0x16c685d63b5c7a04512d73f183b3d7a00da5406ff1f8aad33f8ae2163bab758b",
            28,
        );
        let testnet = sign_l1_action(&wallet, &armed, None, 0, None, Network::Testnet).unwrap();
        assert_sig(
            &testnet,
            "0x4e4f2dbd4107c69783e251b7e1057d9f2b9d11cee213441ccfa2be63516dc5bc",
            "0x706c656b23428c8ba356d68db207e11139ede1670481a9e01ae2dfcdb0e1a678",
            27,
        );
    }

    /// Wire shape of the SDK (`type`, `asset`, `isCross`, `leverage`; the order is hashed) and a
    /// signature that recovers to the signer on both networks. `kerf doctor --network testnet`
    /// runs the same check against the exchange.
    #[test]
    fn update_leverage_wire_shape_and_signature() {
        use crate::signing::{l1_signing_digest, recover_signer};
        let isolated = Action::UpdateLeverage {
            asset: 110002,
            is_cross: false,
            leverage: 5,
        };
        assert_eq!(
            serde_json::to_string(&isolated).unwrap(),
            r#"{"type":"updateLeverage","asset":110002,"isCross":false,"leverage":5}"#
        );
        let cross = Action::UpdateLeverage {
            asset: 0,
            is_cross: true,
            leverage: 20,
        };
        assert_eq!(
            serde_json::to_string(&cross).unwrap(),
            r#"{"type":"updateLeverage","asset":0,"isCross":true,"leverage":20}"#
        );
        assert_eq!(cross.kind(), "updateLeverage");
        assert_eq!(cross.batch_len(), 1);

        // MessagePack: a plain map of exactly four entries, in the SDK's order.
        let bytes = rmp_serde::to_vec_named(&isolated).unwrap();
        assert_eq!(bytes[0], 0x84, "fixmap with 4 entries");
        let keys: Vec<usize> = ["type", "asset", "isCross", "leverage"]
            .iter()
            .map(|key| {
                bytes
                    .windows(key.len())
                    .position(|w| w == key.as_bytes())
                    .expect("key present")
            })
            .collect();
        assert!(
            keys.windows(2).all(|w| w[0] < w[1]),
            "keys in SDK order: {keys:?}"
        );

        // Every field is part of the hash: a different leverage or margin mode is a different action.
        let h = |a: &Action| action_hash(a, None, 7, None).unwrap();
        assert_ne!(
            h(&isolated),
            h(&Action::UpdateLeverage {
                asset: 110002,
                is_cross: false,
                leverage: 6
            })
        );
        assert_ne!(
            h(&isolated),
            h(&Action::UpdateLeverage {
                asset: 110002,
                is_cross: true,
                leverage: 5
            })
        );

        let wallet = Wallet::from_hex(TEST_KEY).unwrap();
        for network in [Network::Mainnet, Network::Testnet] {
            let signature =
                sign_l1_action(&wallet, &isolated, None, 1_700_000_000_000, None, network).unwrap();
            let digest = l1_signing_digest(
                &action_hash(&isolated, None, 1_700_000_000_000, None).unwrap(),
                network,
            );
            assert_eq!(
                recover_signer(&digest, &signature).unwrap(),
                wallet.address(),
                "{network}"
            );
        }
    }

    /// `setReferrer`: the SDK's `{"type": "setReferrer", "code": code}`, a plain two-entry map in
    /// that order. The MessagePack bytes, the action hash and the signatures are fixed here (the
    /// hash is keccak256 of the bytes, the nonce as 8 big-endian bytes and the no-vault byte; the
    /// signature is the phantom-agent signature of `TEST_KEY`) and recover to the signer.
    #[test]
    fn set_referrer_wire_shape_and_signature() {
        use crate::signing::{l1_signing_digest, recover_signer};
        let action = Action::SetReferrer {
            code: "KERF".into(),
        };
        assert_eq!(
            serde_json::to_string(&action).unwrap(),
            r#"{"type":"setReferrer","code":"KERF"}"#
        );
        assert_eq!((action.kind(), action.batch_len()), ("setReferrer", 1));
        // fixmap(2), "type", fixstr(11) "setReferrer", "code", fixstr(4) "KERF"
        let bytes = rmp_serde::to_vec_named(&action).unwrap();
        assert_eq!(
            bytes,
            b"\x82\xa4type\xabsetReferrer\xa4code\xa4KERF".to_vec()
        );
        // the code is part of the hash
        let h = |code: &str| {
            action_hash(&Action::SetReferrer { code: code.into() }, None, 0, None).unwrap()
        };
        assert_ne!(h("KERF"), h("KERG"));
        assert_eq!(
            hex::encode(action_hash(&action, None, 0, None).unwrap()),
            "36a8700bb8d7196dcf8cd9f0f97fa6ada64bda98a40fed92795920949f62f35c"
        );
        let wallet = Wallet::from_hex(TEST_KEY).unwrap();
        for (network, r, s, v) in [
            (
                Network::Mainnet,
                "0x5686edccd95ce595b3515a5255846d4cefa9d9e44364f075947c82d0dfacf2c4",
                "0x1304344d49a0439d4064b0826c0b37d76ae2d74d39757f9f2f88b663277525bc",
                28,
            ),
            (
                Network::Testnet,
                "0x66513eee168766cb9d93114344831b1091a1df60504a8ed69e7c61b2189c3e46",
                "0x5417fc015442b58b20f054829b74857a061169d2a6f255bb4662d64bf7b907f5",
                28,
            ),
        ] {
            let signature = sign_l1_action(&wallet, &action, None, 0, None, network).unwrap();
            assert_sig(&signature, r, s, v);
            let digest = l1_signing_digest(&action_hash(&action, None, 0, None).unwrap(), network);
            assert_eq!(
                recover_signer(&digest, &signature).unwrap(),
                wallet.address()
            );
        }
    }

    /// The builder field changes the hash (the user signs it), and the internally tagged enum has
    /// to serialize as a plain map that starts with `type`.
    #[test]
    fn builder_is_part_of_the_signed_payload() {
        let order = OrderWire::limit(0, true, d("100"), d("1"), Tif::Alo, false, None);
        let plain = Action::Order {
            orders: vec![order.clone()],
            grouping: Grouping::Na,
            builder: None,
        };
        let with_builder = Action::Order {
            orders: vec![order],
            grouping: Grouping::Na,
            builder: Some(BuilderWire {
                b: "0x00000000000000000000000000000000000000aa".into(),
                f: 10,
            }),
        };
        let h1 = action_hash(&plain, None, 1, None).unwrap();
        let h2 = action_hash(&with_builder, None, 1, None).unwrap();
        assert_ne!(h1, h2);

        let bytes = rmp_serde::to_vec_named(&with_builder).unwrap();
        assert_eq!(
            bytes[0], 0x84,
            "fixmap with 4 entries: type, orders, grouping, builder"
        );
        assert_eq!(&bytes[1..6], &[0xa4, b't', b'y', b'p', b'e']);
    }
}
