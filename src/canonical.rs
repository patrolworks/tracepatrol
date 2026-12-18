use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

use crate::error::TraceError;

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// Deterministic canonical JSON serializer: sorted object keys, no floats, compact output.
pub fn canonical_json(value: &Value) -> Result<String, TraceError> {
    let mut out = String::new();
    write_canonical(value, &mut out)?;
    Ok(out)
}

fn write_canonical(value: &Value, out: &mut String) -> Result<(), TraceError> {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(flag) => out.push_str(if *flag { "true" } else { "false" }),
        Value::Number(number) => {
            if let Some(unsigned) = number.as_u64() {
                out.push_str(&unsigned.to_string());
            } else if let Some(signed) = number.as_i64() {
                out.push_str(&signed.to_string());
            } else {
                return Err(TraceError::InvalidField("non-integer canonical number"));
            }
        }
        Value::String(text) => {
            let encoded = serde_json::to_string(text).map_err(|_| TraceError::InvalidJson)?;
            out.push_str(&encoded);
        }
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_canonical(item, out)?;
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_by(|a, b| a.0.cmp(b.0));
            out.push('{');
            for (index, (key, child)) in entries.into_iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                let encoded_key =
                    serde_json::to_string(key).map_err(|_| TraceError::InvalidJson)?;
                out.push_str(&encoded_key);
                out.push(':');
                write_canonical(child, out)?;
            }
            out.push('}');
        }
    }
    Ok(())
}

pub fn canonical_object(entries: impl IntoIterator<Item = (String, Value)>) -> Value {
    let mut map = BTreeMap::new();
    for (key, value) in entries {
        map.insert(key, value);
    }
    let mut object = serde_json::Map::new();
    for (key, value) in map {
        object.insert(key, value);
    }
    Value::Object(object)
}

/// Canonicalize a non-negative decimal string using the fixed shortest-round-trip formatting
/// rules: scientific notation when the most-significant exponent is < -6 or >= 21, otherwise
/// plain decimal; no trailing zeros and never -0.
pub fn canonical_decimal(input: &str) -> Result<String, TraceError> {
    if input.is_empty() || input.len() > 128 {
        return Err(TraceError::InvalidField("decimal length"));
    }
    let bytes = input.as_bytes();
    let mut index = 0usize;
    let mut negative = false;
    if bytes.get(index) == Some(&b'-') {
        negative = true;
        index += 1;
    } else if bytes.get(index) == Some(&b'+') {
        index += 1;
    }
    let int_start = index;
    while bytes.get(index).is_some_and(u8::is_ascii_digit) {
        index += 1;
    }
    let int_part = &input[int_start..index];
    let mut frac_part = "";
    if bytes.get(index) == Some(&b'.') {
        index += 1;
        let frac_start = index;
        while bytes.get(index).is_some_and(u8::is_ascii_digit) {
            index += 1;
        }
        frac_part = &input[frac_start..index];
    }
    if int_part.is_empty() && frac_part.is_empty() {
        return Err(TraceError::InvalidField("decimal syntax"));
    }
    if int_part.len() + frac_part.len() > 64 {
        return Err(TraceError::InvalidField("decimal precision"));
    }
    let mut exponent: i64 = 0;
    if matches!(bytes.get(index), Some(b'e' | b'E')) {
        index += 1;
        let exp_start = index;
        if matches!(bytes.get(index), Some(b'+' | b'-')) {
            index += 1;
        }
        let digit_start = index;
        while bytes.get(index).is_some_and(u8::is_ascii_digit) {
            index += 1;
        }
        if digit_start == index {
            return Err(TraceError::InvalidField("decimal exponent"));
        }
        let exp = input[exp_start..index]
            .parse::<i64>()
            .map_err(|_| TraceError::InvalidField("decimal exponent"))?;
        if !(-10_000..=10_000).contains(&exp) {
            return Err(TraceError::InvalidField("decimal exponent"));
        }
        exponent = exp;
    }
    if index != input.len() {
        return Err(TraceError::InvalidField("decimal trailing data"));
    }
    exponent -= frac_part.len() as i64;
    let mut digits = format!("{int_part}{frac_part}");
    let trimmed = digits.trim_start_matches('0').to_string();
    digits = trimmed;
    if digits.is_empty() {
        return Ok("0".to_string());
    }
    while digits.ends_with('0') {
        digits.pop();
        exponent += 1;
    }
    if negative {
        // Only -0 (already handled) is non-negative; reject negative non-zero values.
        return Err(TraceError::InvalidField("negative decimal"));
    }
    format_decimal_digits(&digits, exponent)
}

fn format_decimal_digits(digits: &str, exponent: i64) -> Result<String, TraceError> {
    if digits.is_empty() {
        return Ok("0".to_string());
    }
    let msd_exponent = digits.len() as i64 - 1 + exponent;
    if !(-10_000..=10_000).contains(&msd_exponent) {
        return Err(TraceError::InvalidField("decimal range"));
    }
    if !(-6..21).contains(&msd_exponent) {
        let mut out = String::new();
        out.push_str(&digits[..1]);
        if digits.len() > 1 {
            out.push('.');
            out.push_str(&digits[1..]);
        }
        out.push('e');
        out.push_str(&msd_exponent.to_string());
        Ok(out)
    } else {
        let point = digits.len() as i64 + exponent;
        let mut out = String::new();
        if point <= 0 {
            out.push_str("0.");
            for _ in 0..(-point) {
                out.push('0');
            }
            out.push_str(digits);
        } else if point >= digits.len() as i64 {
            out.push_str(digits);
            for _ in 0..(point - digits.len() as i64) {
                out.push('0');
            }
        } else {
            let split = point as usize;
            out.push_str(&digits[..split]);
            out.push('.');
            out.push_str(&digits[split..]);
        }
        Ok(out)
    }
}

/// Canonicalize a finite f64 via its shortest round-trip representation.
pub fn canonical_f64_decimal(value: f64) -> Result<String, TraceError> {
    if !value.is_finite() {
        return Err(TraceError::InvalidField("non-finite number"));
    }
    if value == 0.0 {
        return Ok("0".to_string());
    }
    let scientific = format!("{value:e}");
    canonical_decimal(&scientific)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decimal_golden_round_trip() {
        assert_eq!(canonical_decimal("0.1").unwrap(), "0.1");
        assert_eq!(canonical_decimal("1.0").unwrap(), "1");
        assert_eq!(canonical_decimal("1.00").unwrap(), "1");
        assert_eq!(canonical_decimal("-0").unwrap(), "0");
        assert_eq!(
            canonical_decimal("9007199254740992").unwrap(),
            "9007199254740992"
        );
        assert_eq!(canonical_decimal("1e21").unwrap(), "1e21");
        assert_eq!(canonical_decimal("1e-7").unwrap(), "1e-7");
        assert_eq!(canonical_decimal("0.10").unwrap(), "0.1");
        assert!(canonical_decimal("-1").is_err());
        assert!(canonical_decimal("NaN").is_err());
        assert!(canonical_decimal("1.2.3").is_err());
    }

    #[test]
    fn f64_golden_round_trip() {
        assert_eq!(canonical_f64_decimal(-0.0).unwrap(), "0");
        assert_eq!(canonical_f64_decimal(0.1).unwrap(), "0.1");
        assert_eq!(canonical_f64_decimal(1.00).unwrap(), "1");
        assert_eq!(
            canonical_f64_decimal(9007199254740992.0).unwrap(),
            "9007199254740992"
        );
        assert_eq!(canonical_f64_decimal(1e21).unwrap(), "1e21");
        assert_eq!(canonical_f64_decimal(1e-7).unwrap(), "1e-7");
        assert!(canonical_f64_decimal(f64::NAN).is_err());
    }

    #[test]
    fn canonical_json_sorts_keys() {
        let value = serde_json::json!({"b": 1, "a": {"z": true, "c": "x"}});
        assert_eq!(
            canonical_json(&value).unwrap(),
            r#"{"a":{"c":"x","z":true},"b":1}"#
        );
    }
}
