use serde::de::{self, Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Number, Value};
use std::fmt;

use crate::error::TraceError;

struct StrictValue(Value);

fn validate_unicode_string(text: &str) -> Result<(), String> {
    if text.chars().any(|ch| ch.is_control()) {
        return Err("control character in JSON string".to_string());
    }
    Ok(())
}

struct StrictVisitor;

impl<'de> Visitor<'de> for StrictVisitor {
    type Value = StrictValue;

    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("a strict JSON value")
    }

    fn visit_bool<E>(self, value: bool) -> Result<Self::Value, E> {
        Ok(StrictValue(Value::Bool(value)))
    }

    fn visit_i64<E>(self, value: i64) -> Result<Self::Value, E> {
        Ok(StrictValue(Value::Number(Number::from(value))))
    }

    fn visit_u64<E>(self, value: u64) -> Result<Self::Value, E> {
        Ok(StrictValue(Value::Number(Number::from(value))))
    }

    fn visit_f64<E>(self, value: f64) -> Result<Self::Value, E>
    where
        E: de::Error,
    {
        let Some(number) = Number::from_f64(value) else {
            return Err(E::custom("non-finite JSON number"));
        };
        Ok(StrictValue(Value::Number(number)))
    }

    fn visit_str<E>(self, value: &str) -> Result<Self::Value, E>
    where
        E: de::Error,
    {
        validate_unicode_string(value).map_err(E::custom)?;
        Ok(StrictValue(Value::String(value.to_string())))
    }

    fn visit_string<E>(self, value: String) -> Result<Self::Value, E>
    where
        E: de::Error,
    {
        validate_unicode_string(&value).map_err(E::custom)?;
        Ok(StrictValue(Value::String(value)))
    }

    fn visit_none<E>(self) -> Result<Self::Value, E> {
        Ok(StrictValue(Value::Null))
    }

    fn visit_unit<E>(self) -> Result<Self::Value, E> {
        Ok(StrictValue(Value::Null))
    }

    fn visit_some<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
    where
        D: Deserializer<'de>,
    {
        StrictValue::deserialize(deserializer)
    }

    fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
    where
        A: SeqAccess<'de>,
    {
        let mut values = Vec::new();
        while let Some(item) = seq.next_element::<StrictValue>()? {
            values.push(item.0);
        }
        Ok(StrictValue(Value::Array(values)))
    }

    fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
    where
        A: MapAccess<'de>,
    {
        let mut out = Map::new();
        while let Some(key) = map.next_key::<String>()? {
            validate_unicode_string(&key).map_err(de::Error::custom)?;
            if out.contains_key(&key) {
                return Err(de::Error::custom("duplicate JSON key"));
            }
            let value = map.next_value::<StrictValue>()?;
            out.insert(key, value.0);
        }
        Ok(StrictValue(Value::Object(out)))
    }
}

impl<'de> Deserialize<'de> for StrictValue {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        deserializer.deserialize_any(StrictVisitor)
    }
}

/// Parse JSON rejecting duplicate keys, non-finite numbers, invalid Unicode/control chars and
/// trailing data.
pub fn parse_strict(input: &[u8]) -> Result<Value, TraceError> {
    if std::str::from_utf8(input).is_err() {
        return Err(TraceError::InvalidJson);
    }
    let mut deserializer = serde_json::Deserializer::from_slice(input);
    let value = StrictValue::deserialize(&mut deserializer).map_err(|_| TraceError::InvalidJson)?;
    deserializer.end().map_err(|_| TraceError::InvalidJson)?;
    Ok(value.0)
}

pub fn parse_strict_str(input: &str) -> Result<Value, TraceError> {
    parse_strict(input.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_duplicate_keys_nested() {
        assert!(parse_strict_str(r#"{"a":1,"a":2}"#).is_err());
        assert!(parse_strict_str(r#"{"outer":{"x":1,"x":2}}"#).is_err());
    }

    #[test]
    fn rejects_non_finite_and_control_chars() {
        assert!(parse_strict_str(r#"{"a":NaN}"#).is_err());
        assert!(parse_strict_str(r#"{"a":Infinity}"#).is_err());
        assert!(parse_strict_str(r#"{"a":1e400}"#).is_err());
        assert!(parse_strict_str("{\"a\":\"bad\u{0001}char\"}").is_err());
        assert!(parse_strict_str(r#"{"a":"bad\u0001char"}"#).is_err());
    }

    #[test]
    fn accepts_regular_json() {
        assert_eq!(parse_strict_str(r#"{"a":1,"b":true}"#).unwrap()["a"], 1);
    }
}
