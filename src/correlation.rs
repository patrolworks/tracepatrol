//! R6.2.1 typed correlation context shared by trace/1, OTLP and `/v1/trace`.

use std::collections::BTreeMap;

use serde_json::Value;

use crate::fsutil::is_safe_identifier;

pub const HARNESSES: &[&str] = &[
    "claude-code",
    "codex",
    "opencode",
    "agy",
    "grok",
    "ollama",
    "muse",
    "hc",
    "other",
];
pub const ACTORS: &[&str] = &["operator", "agent", "harness", "system"];
pub const STEPS: &[&str] = &[
    "dispatch", "card", "pr", "review", "ci", "build", "test", "merge", "teardown", "watchdog",
    "other",
];
pub const TOKEN_TYPES: &[&str] = &["input", "output", "cache_read", "cache_creation", "unknown"];

pub const CONTEXT_KEYS: &[&str] = &[
    "tracepatrol.harness",
    "tracepatrol.actor",
    "tracepatrol.run_id",
    "tracepatrol.card",
    "tracepatrol.issue",
    "tracepatrol.pr",
    "tracepatrol.step",
    "tracepatrol.token.type",
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ContextValue {
    Number(u64),
    Text(String),
}

impl ContextValue {
    pub fn as_text(&self) -> Option<&str> {
        match self {
            Self::Text(text) => Some(text.as_str()),
            Self::Number(_) => None,
        }
    }

    pub fn as_number(&self) -> Option<u64> {
        match self {
            Self::Number(number) => Some(*number),
            Self::Text(_) => None,
        }
    }
}

pub fn is_context_key(key: &str) -> bool {
    CONTEXT_KEYS.contains(&key)
}

pub fn valid_run_id(text: &str) -> bool {
    text.len() == 32
        && text
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub fn valid_step(text: &str) -> bool {
    STEPS.contains(&text)
}

pub fn valid_token_type(text: &str) -> bool {
    TOKEN_TYPES.contains(&text)
}

pub fn valid_actor(text: &str) -> bool {
    ACTORS.contains(&text)
}

pub fn map_harness(text: &str) -> Option<&'static str> {
    if !is_safe_identifier(text) {
        return None;
    }
    for harness in HARNESSES {
        if *harness == text {
            return Some(*harness);
        }
    }
    Some("other")
}

/// Minimal Claude native token-type mapping; unknown native values drop.
pub fn map_claude_token_type(native: &str) -> Option<&'static str> {
    match native {
        "input" => Some("input"),
        "output" => Some("output"),
        "cacheRead" => Some("cache_read"),
        "cacheCreation" => Some("cache_creation"),
        _ => None,
    }
}

pub fn normalize_string_context(key: &str, raw: &str) -> Option<ContextValue> {
    match key {
        "tracepatrol.card" | "tracepatrol.issue" | "tracepatrol.pr" => {
            if raw.is_empty() || !raw.bytes().all(|byte| byte.is_ascii_digit()) {
                return None;
            }
            let number = raw.parse::<u64>().ok()?;
            (number >= 1 && number <= i64::MAX as u64).then_some(ContextValue::Number(number))
        }
        "tracepatrol.step" => valid_step(raw).then(|| ContextValue::Text(raw.to_string())),
        "tracepatrol.run_id" => valid_run_id(raw).then(|| ContextValue::Text(raw.to_string())),
        "tracepatrol.token.type" => {
            valid_token_type(raw).then(|| ContextValue::Text(raw.to_string()))
        }
        "tracepatrol.harness" => {
            map_harness(raw).map(|value| ContextValue::Text(value.to_string()))
        }
        "tracepatrol.actor" => valid_actor(raw).then(|| ContextValue::Text(raw.to_string())),
        _ => None,
    }
}

/// Strict trace/1 JSON attribute normalization for correlation keys (numbers are JSON ints only).
pub fn normalize_json_attr_context(key: &str, value: &Value) -> Option<ContextValue> {
    match key {
        "tracepatrol.card" | "tracepatrol.issue" | "tracepatrol.pr" => {
            let number = value.as_u64()?;
            (number >= 1 && number <= i64::MAX as u64).then_some(ContextValue::Number(number))
        }
        "tracepatrol.step"
        | "tracepatrol.run_id"
        | "tracepatrol.token.type"
        | "tracepatrol.harness"
        | "tracepatrol.actor" => value
            .as_str()
            .and_then(|text| normalize_string_context(key, text)),
        _ => None,
    }
}

/// Resolve optional context sources. Each layer maps a context key present in that source to
/// its normalized value, or None when the source supplied an invalid value.
/// - any present invalid source drops the field (never falls back to another source);
/// - present valid sources with different values conflict (Err);
/// - same value across sources is accepted.
#[allow(clippy::result_unit_err)]
pub fn resolve_layers(
    layers: &[&BTreeMap<String, Option<ContextValue>>],
) -> Result<BTreeMap<String, ContextValue>, ()> {
    let mut resolved = BTreeMap::new();
    for key in CONTEXT_KEYS {
        let mut present = Vec::new();
        for layer in layers {
            if let Some(value) = layer.get(*key) {
                present.push(value);
            }
        }
        if present.is_empty() {
            continue;
        }
        if present.iter().any(|value| value.is_none()) {
            continue;
        }
        let first = present[0].as_ref().unwrap();
        if present
            .iter()
            .skip(1)
            .any(|value| value.as_ref().unwrap() != first)
        {
            return Err(());
        }
        resolved.insert((*key).to_string(), first.clone());
    }
    Ok(resolved)
}

pub fn header_key(name: &str) -> Option<&'static str> {
    match name.to_ascii_lowercase().as_str() {
        "x-tracepatrol-harness" => Some("tracepatrol.harness"),
        "x-tracepatrol-actor" => Some("tracepatrol.actor"),
        "x-tracepatrol-run-id" => Some("tracepatrol.run_id"),
        "x-tracepatrol-card" => Some("tracepatrol.card"),
        "x-tracepatrol-issue" => Some("tracepatrol.issue"),
        "x-tracepatrol-pr" => Some("tracepatrol.pr"),
        "x-tracepatrol-step" => Some("tracepatrol.step"),
        "x-tracepatrol-token-type" | "x-tracepatrol-token.type" => Some("tracepatrol.token.type"),
        _ => None,
    }
}

pub fn context_to_json(value: &ContextValue) -> Value {
    match value {
        ContextValue::Number(number) => Value::Number((*number).into()),
        ContextValue::Text(text) => Value::String(text.clone()),
    }
}
