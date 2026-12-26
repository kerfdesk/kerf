// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A request that acts on money says what it wants, or it is refused: a field the desk does not know is never dropped.
//!
//! `serde` leaves out what it does not know. A stop's level sent as `stop_price` left a request without a level, and the
//! answer was `ok` with the standing stop taken off; `reduceonly` opened a position, `max_day_los_usd` made a bot
//! without the limit. [`Strict`] stands where `Json` stood on such routes: the names come from the type itself
//! ([`fields_of`]), so a field added to it is known here at once. The answer is the desk's own 400, with the name that
//! is not known and the ones that are.

use axum::body::{Body, Bytes};
use axum::extract::rejection::JsonRejection;
use axum::extract::{FromRequest, Request};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::de::{DeserializeOwned, Visitor};
use serde::{Deserialize, Deserializer};
use serde_json::{json, Value};
use std::cell::Cell;

use hl_engines::bracket::BracketConfig;
use hl_engines::tp_ladder::TpRung;

/// The names a struct with derived `Deserialize` takes: the ones it hands to the deserializer. A struct with a flattened
/// part hands none and writes its own list in [`Asked::keys`].
pub(crate) fn fields_of<T: DeserializeOwned>() -> Vec<&'static str> {
    struct Ask<'a>(&'a Cell<&'static [&'static str]>);
    impl<'de> Deserializer<'de> for Ask<'_> {
        type Error = serde::de::value::Error;
        fn deserialize_struct<V: Visitor<'de>>(
            self,
            _name: &'static str,
            fields: &'static [&'static str],
            visitor: V,
        ) -> Result<V::Value, Self::Error> {
            self.0.set(fields);
            self.deserialize_any(visitor)
        }
        fn deserialize_any<V: Visitor<'de>>(self, _: V) -> Result<V::Value, Self::Error> {
            Err(serde::de::Error::custom("only the names were asked"))
        }
        serde::forward_to_deserialize_any! {
            bool i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 f32 f64 char str string bytes byte_buf option unit
            unit_struct newtype_struct seq tuple tuple_struct map enum identifier ignored_any
        }
    }
    let names: Cell<&'static [&'static str]> = Cell::new(&[]);
    let _ = T::deserialize(Ask(&names));
    names.get().to_vec()
}

/// A part of a request inside a field of it: the field, and the check of what stands there.
pub(crate) type Part = (&'static str, fn(&Value) -> Result<(), String>);

/// A request, or a part of one, whose every name is known.
pub(crate) trait Asked: DeserializeOwned {
    fn keys() -> Vec<&'static str> {
        fields_of::<Self>()
    }
    /// the fields that are structs of their own (or lists of them)
    fn parts() -> Vec<Part> {
        Vec::new()
    }
    /// what must be there and why, beyond what the type itself asks for
    fn must(_: &serde_json::Map<String, Value>) -> Result<(), String> {
        Ok(())
    }
}

/// Refuses a name `T` does not take, in it and in its parts. What is no object is left to the type.
pub(crate) fn check<T: Asked>(value: &Value) -> Result<(), String> {
    if let Some(list) = value.as_array() {
        return list.iter().try_for_each(check::<T>);
    }
    let Some(sent) = value.as_object() else {
        return Ok(());
    };
    let keys = T::keys();
    if let Some(name) = sent.keys().find(|k| !keys.contains(&k.as_str())) {
        return Err(format!(
            "unknown field `{name}`: nothing was done. This request takes: {}",
            keys.join(", ")
        ));
    }
    for (field, part) in T::parts() {
        if let Some(inside) = sent.get(field) {
            part(inside).map_err(|e| format!("`{field}`: {e}"))?;
        }
    }
    T::must(sent)
}

/// The same for a part that is one of several kinds (`{"kind": "smart_maker", ..}`): the names are those of its kind, which
/// the type writes back. Only a request is asked this way: a file saved by an earlier version is read as it is. What
/// the type does not take is left to it.
pub(crate) fn check_kind<T: DeserializeOwned + serde::Serialize>(
    value: &Value,
) -> Result<(), String> {
    if let Some(list) = value.as_array() {
        return list.iter().try_for_each(check_kind::<T>);
    }
    let (Some(sent), Ok(read)) = (value.as_object(), T::deserialize(value)) else {
        return Ok(());
    };
    let whole = serde_json::to_value(read).unwrap_or_default();
    let names = whole.as_object().cloned().unwrap_or_default();
    let Some(name) = sent.keys().find(|k| !names.contains_key(*k)) else {
        return Ok(());
    };
    let takes: Vec<&str> = names.keys().map(String::as_str).collect();
    Err(format!(
        "unknown field `{name}`: nothing was done. `{}` takes: {}",
        whole["kind"].as_str().unwrap_or("it"),
        takes.join(", ")
    ))
}

/// `Json` for a request that acts on money (see the module).
pub(crate) struct Strict<T>(pub T);

#[axum::async_trait]
impl<T: Asked, S: Send + Sync> FromRequest<S> for Strict<T> {
    type Rejection = Response;

    async fn from_request(request: Request, state: &S) -> Result<Self, Response> {
        let (parts, body) = request.into_parts();
        let bytes = Bytes::from_request(Request::from_parts(parts.clone(), body), state)
            .await
            .map_err(IntoResponse::into_response)?;
        let again = Request::from_parts(parts, Body::from(bytes.clone()));
        let read = Json::<T>::from_request(again, state).await;
        // not JSON at all, or not sent as JSON: `Json`'s own answer
        if let Err(no) = &read {
            if !matches!(no, JsonRejection::JsonDataError(_)) {
                return Err(read.err().expect("just seen").into_response());
            }
        }
        // the name that is not known first: it is why another one is missing
        let known = serde_json::from_slice::<Value>(&bytes)
            .map_err(|e| e.to_string())
            .and_then(|value| match value.is_object() {
                true => check::<T>(&value),
                // a list would be read by the places of its values, past every name
                false => Err("the request is an object with named fields: nothing was done".into()),
            });
        match (known, read) {
            (Ok(()), Ok(Json(value))) => Ok(Strict(value)),
            (Err(why), _) => Err(refused(&why)),
            (Ok(()), Err(no)) => Err(refused(&no.body_text())),
        }
    }
}

fn refused(why: &str) -> Response {
    let answer = json!({ "ok": false, "error": why });
    (StatusCode::BAD_REQUEST, Json(answer)).into_response()
}

/// For `#[serde(deserialize_with)]` of a field that may be left out: the part in it, with every name known.
pub(crate) fn part<'de, D, T>(from: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Asked,
{
    let value = Value::deserialize(from)?;
    if value.is_null() {
        return Ok(None);
    }
    check::<T>(&value).map_err(serde::de::Error::custom)?;
    T::deserialize(value)
        .map(Some)
        .map_err(serde::de::Error::custom)
}

/// The same for a list of parts.
pub(crate) fn parts<'de, D, T>(from: D) -> Result<Option<Vec<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Asked,
{
    let value = Value::deserialize(from)?;
    check::<T>(&value).map_err(serde::de::Error::custom)?;
    Option::<Vec<T>>::deserialize(value).map_err(serde::de::Error::custom)
}

/// Settings that are saved whole: a field left out would be the default, which for a limit is "none".
pub(crate) fn whole<T: serde::Serialize + Default>(
    sent: &serde_json::Map<String, Value>,
    but: &[&str],
) -> Result<(), String> {
    let all = serde_json::to_value(T::default()).unwrap_or_default();
    let missing: Vec<&str> = all
        .as_object()
        .into_iter()
        .flat_map(|all| all.keys())
        .map(String::as_str)
        .filter(|k| !sent.contains_key(*k) && !but.contains(k))
        .collect();
    if missing.is_empty() {
        return Ok(());
    }
    Err(format!(
        "these settings are saved whole, and {} left out: nothing was changed. Read them, change what you want and send them all; null is \"no limit\"",
        match missing.as_slice() {
            [one] => format!("`{one}` was"),
            many => format!("`{}` were", many.join("`, `")),
        }
    ))
}

/// A field whose `null` (or absence) takes something off: only a `null` that was written does.
pub(crate) fn named(
    sent: &serde_json::Map<String, Value>,
    field: &str,
    otherwise: &str,
) -> Result<(), String> {
    if sent.contains_key(field) {
        return Ok(());
    }
    Err(format!(
        "`{field}` is missing: nothing was done. {otherwise}"
    ))
}

/// Fields that say one thing each in its own way (a size in coins, in USD): a request names one of them. With two the
/// desk chose by itself: `{"size": 0, "usd": 300}` went out as $300, `{"size": 1, "usd": 300}` as one coin.
pub(crate) fn one_of(sent: &serde_json::Map<String, Value>, ways: &[&str]) -> Result<(), String> {
    let given: Vec<&str> = ways
        .iter()
        .copied()
        .filter(|way| sent.get(*way).is_some_and(|v| !v.is_null()))
        .collect();
    if given.len() < 2 {
        return Ok(());
    }
    Err(format!(
        "`{}` are given together, and each is the whole size: nothing was done. Send one of them",
        given.join("` and `")
    ))
}

/// Types with nothing but their own fields, the fields of which only one is given, and the parts in them:
/// `Type ["one", "other"] { field: Part, .. }`.
macro_rules! asked {
    ($($kind:ty $([$($way:literal),*])? $({ $($field:literal: $part:ty),* $(,)? })?),* $(,)?) => {
        $(impl $crate::strict::Asked for $kind {
            fn must(_sent: &serde_json::Map<String, serde_json::Value>) -> Result<(), String> {
                $($crate::strict::one_of(_sent, &[$($way),*])?;)?
                Ok(())
            }
            fn parts() -> Vec<(&'static str, fn(&serde_json::Value) -> Result<(), String>)> {
                vec![$($(($field, $crate::strict::check::<$part> as fn(&serde_json::Value) -> Result<(), String>)),*)?]
            }
        })*
    };
}
pub(crate) use asked;

asked! {
    BracketConfig { "tp_ladder": TpRung },
    TpRung,
    hl_engines::maker_chase::ToxicityConfig,
    hl_engines::passive_twap::AdaptiveSlice,
    hl_engines::pairs_engine::FundingGuardConfig,
    crate::bot_wall::Limits { "hours": crate::bot_wall::Hours },
    crate::bot_wall::Hours,
}

impl Asked for hl_engines::rules::Rule {
    fn parts() -> Vec<Part> {
        vec![
            ("triggers", check_kind::<hl_engines::rules::Trigger>),
            ("actions", check_kind::<hl_engines::rules::Action>),
        ]
    }
}

impl Asked for hl_engines::position_protector::ProtectConfig {
    /// both modes' names: the type is flattened over a tagged enum and hands none (a test holds the list to the type)
    fn keys() -> Vec<&'static str> {
        vec![
            "mode",
            "cooldown_ms",
            "trigger_pct",
            "trigger_bps",
            "offset_bps",
            "after_tp1",
            "activate_pct",
            "trail_pct",
            "min_step_bps",
            "trail_bps",
            "trail_usd",
            "activate_px",
        ]
    }
}

#[cfg(test)]
#[path = "strict_tests.rs"]
mod tests;
