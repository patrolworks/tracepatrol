//! `tracepatrol emit`: bounded local flow emitter to POST /v1/trace.

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::{Duration, Instant};

use serde_json::{Map, Value};
use zeroize::Zeroizing;

use crate::correlation::{
    context_to_json, map_harness, normalize_string_context, valid_actor, ContextValue,
};
use crate::error::TraceError;

#[derive(Clone, Debug, Default)]
pub struct EmitContext {
    pub harness: Option<String>,
    pub actor: Option<String>,
    pub outcome: Option<String>,
    pub run_id: Option<String>,
    pub card: Option<String>,
    pub issue: Option<String>,
    pub pr: Option<String>,
    pub step: Option<String>,
    pub token_type: Option<String>,
}

#[derive(Clone, Debug)]
pub struct EmitOutcome {
    pub attempts: usize,
    pub status: Option<u16>,
    pub body: Option<String>,
}

pub fn generate_event_id() -> Result<String, TraceError> {
    let mut random = [0u8; 16];
    getrandom::fill(&mut random).map_err(|_| TraceError::Io)?;
    Ok(hex::encode(random))
}

/// Parse a literal loopback HTTP endpoint (only `127.0.0.1` or `[::1]`, path /v1/trace).
pub fn parse_endpoint(raw: &str) -> Result<(String, u16), TraceError> {
    let Some(rest) = raw.strip_prefix("http://") else {
        return Err(TraceError::InvalidConfig(
            "emit endpoint must be http loopback",
        ));
    };
    let (authority, path) = match rest.split_once('/') {
        Some((authority, path)) => (authority, format!("/{path}")),
        None => (rest, "/v1/trace".to_string()),
    };
    if path != "/v1/trace"
        || authority.contains('@')
        || authority.contains('?')
        || authority.contains('#')
    {
        return Err(TraceError::InvalidConfig("invalid emit endpoint"));
    }
    let (host, port_text) = if let Some(rest) = authority.strip_prefix("[::1]") {
        let Some(port) = rest.strip_prefix(':') else {
            return Err(TraceError::InvalidConfig("emit endpoint requires port"));
        };
        ("::1", port)
    } else if let Some((host, port)) = authority.split_once(':') {
        if host != "127.0.0.1" {
            return Err(TraceError::InvalidConfig("emit endpoint must be loopback"));
        }
        ("127.0.0.1", port)
    } else {
        return Err(TraceError::InvalidConfig("emit endpoint requires port"));
    };
    if port_text.is_empty() || !port_text.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(TraceError::InvalidConfig("invalid emit endpoint port"));
    }
    let port = port_text
        .parse::<u16>()
        .ok()
        .filter(|port| *port > 0)
        .ok_or(TraceError::InvalidConfig("invalid emit endpoint port"))?;
    Ok((host.to_string(), port))
}

fn insert_event_context(attrs: &mut Map<String, Value>, key: &str, raw: Option<&String>) {
    let Some(raw) = raw else {
        return;
    };
    if let Some(value) = normalize_string_context(key, raw) {
        attrs.insert(key.to_string(), context_to_json(&value));
    }
}

fn valid_caller_event_id(value: &str) -> bool {
    if (1..=128).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return true;
    }
    if value.len() == 36 {
        let groups: Vec<&str> = value.split('-').collect();
        return groups.len() == 5
            && groups
                .iter()
                .zip([8usize, 4, 4, 4, 12])
                .all(|(group, len)| {
                    group.len() == len && group.bytes().all(|byte| byte.is_ascii_hexdigit())
                });
    }
    false
}

/// Enrich one event with CSPRNG id, project/repository and public correlation context.
/// Invalid optional values are dropped without echo; id is always regenerated before attempt 1.
pub fn prepare_event(
    mut event: Value,
    project: &str,
    repository: &str,
    context: &EmitContext,
) -> Result<Value, TraceError> {
    let Value::Object(obj) = &mut event else {
        return Err(TraceError::Rejected("emit input must be a JSON object"));
    };
    match obj.get("project") {
        None => {
            obj.insert("project".to_string(), Value::String(project.to_string()));
        }
        Some(Value::String(existing)) if existing == project => {}
        _ => return Err(TraceError::Rejected("event project does not match flags")),
    }
    match obj.get("repository") {
        None => {
            obj.insert(
                "repository".to_string(),
                Value::String(repository.to_string()),
            );
        }
        Some(Value::String(existing)) if existing == repository => {}
        _ => {
            return Err(TraceError::Rejected(
                "event repository does not match flags",
            ))
        }
    }
    let id = match obj.get("id") {
        Some(Value::String(existing)) if valid_caller_event_id(existing) => existing.clone(),
        _ => generate_event_id()?,
    };
    obj.insert("id".to_string(), Value::String(id));
    if let Some(harness) = &context.harness {
        if let Some(mapped) = map_harness(harness) {
            obj.insert("harness".to_string(), Value::String(mapped.to_string()));
        }
    }
    if let Some(actor) = &context.actor {
        if valid_actor(actor) {
            obj.insert("actor".to_string(), Value::String(actor.clone()));
        }
    }
    if let Some(outcome) = &context.outcome {
        if ["ok", "error", "cancelled", "unknown"].contains(&outcome.as_str()) {
            obj.insert("outcome".to_string(), Value::String(outcome.clone()));
        }
    }
    let mut attrs = match obj.remove("attributes") {
        Some(Value::Object(map)) => map,
        _ => Map::new(),
    };
    insert_event_context(&mut attrs, "tracepatrol.run_id", context.run_id.as_ref());
    insert_event_context(&mut attrs, "tracepatrol.card", context.card.as_ref());
    insert_event_context(&mut attrs, "tracepatrol.issue", context.issue.as_ref());
    insert_event_context(&mut attrs, "tracepatrol.pr", context.pr.as_ref());
    insert_event_context(&mut attrs, "tracepatrol.step", context.step.as_ref());
    insert_event_context(
        &mut attrs,
        "tracepatrol.token.type",
        context.token_type.as_ref(),
    );
    if !attrs.is_empty() {
        obj.insert("attributes".to_string(), Value::Object(attrs));
    }
    Ok(event)
}

fn build_request(host: &str, port: u16, token: &[u8], body: &[u8]) -> Zeroizing<Vec<u8>> {
    let host_header = if host == "::1" {
        format!("[::1]:{port}")
    } else {
        format!("127.0.0.1:{port}")
    };
    let mut request = Zeroizing::new(Vec::with_capacity(body.len() + 256));
    request.extend_from_slice(
        format!(
            "POST /v1/trace HTTP/1.1\r\nHost: {host_header}\r\nContent-Type: application/x-ndjson\r\nContent-Length: {}\r\nConnection: close\r\nAuthorization: Bearer ",
            body.len()
        )
        .as_bytes(),
    );
    request.extend_from_slice(token);
    request.extend_from_slice(b"\r\n\r\n");
    request.extend_from_slice(body);
    request
}

fn response_body(response: &[u8]) -> String {
    let Some(split) = response.windows(4).position(|window| window == b"\r\n\r\n") else {
        return String::new();
    };
    let head = String::from_utf8_lossy(&response[..split]);
    let mut content_length = None;
    for line in head.lines().skip(1) {
        if let Some((name, value)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("content-length") {
                content_length = value.trim().parse::<usize>().ok();
            }
        }
    }
    let body = &response[split + 4..];
    let body = match content_length {
        Some(length) if length <= body.len() => &body[..length],
        _ => body,
    };
    String::from_utf8_lossy(body).to_string()
}

fn post_once(
    host: &str,
    port: u16,
    token: &[u8],
    body: &[u8],
    timeout: Duration,
) -> Result<(u16, Option<u64>, String), TraceError> {
    let deadline = Instant::now() + timeout;
    let address: SocketAddr = if host == "::1" {
        format!("[::1]:{port}")
            .parse()
            .map_err(|_| TraceError::InvalidConfig("invalid endpoint"))?
    } else {
        format!("127.0.0.1:{port}")
            .parse()
            .map_err(|_| TraceError::InvalidConfig("invalid endpoint"))?
    };
    let mut stream = TcpStream::connect_timeout(&address, timeout).map_err(|_| TraceError::Io)?;
    let remaining = deadline
        .checked_duration_since(Instant::now())
        .filter(|remaining| !remaining.is_zero())
        .ok_or(TraceError::Io)?;
    stream
        .set_write_timeout(Some(remaining))
        .map_err(|_| TraceError::Io)?;
    let request = build_request(host, port, token, body);
    stream.write_all(&request).map_err(|_| TraceError::Io)?;
    stream.flush().map_err(|_| TraceError::Io)?;
    drop(request);
    let mut response = Vec::new();
    let mut buffer = [0u8; 4096];
    loop {
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .filter(|remaining| !remaining.is_zero())
            .ok_or(TraceError::Io)?;
        stream
            .set_read_timeout(Some(remaining))
            .map_err(|_| TraceError::Io)?;
        match stream.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => response.extend_from_slice(&buffer[..read]),
            Err(_) => return Err(TraceError::Io),
        }
    }
    let Some(split) = response.windows(4).position(|window| window == b"\r\n\r\n") else {
        return Err(TraceError::Io);
    };
    let head = String::from_utf8_lossy(&response[..split]);
    let mut status = None;
    let mut retry_after_ms = None;
    for line in head.lines() {
        if status.is_none() {
            status = line
                .split_whitespace()
                .nth(1)
                .and_then(|code| code.parse::<u16>().ok());
            continue;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("retry-after") {
                retry_after_ms = value
                    .trim()
                    .parse::<u64>()
                    .ok()
                    .map(|seconds| seconds.saturating_mul(1000));
            }
        }
    }
    let status = status.ok_or(TraceError::Io)?;
    Ok((status, retry_after_ms, response_body(&response)))
}

fn retry_backoff_ms(attempt: usize, retry_after_ms: Option<u64>) -> u64 {
    let base = 100u64.saturating_mul(attempt as u64);
    base.max(retry_after_ms.unwrap_or(0).min(1000))
}

/// Bounded retry with the exact same body (same generated ids in every retry) and a total
/// wall-clock deadline independent of retries x per-attempt timeout/backoff.
pub fn post_with_retries(
    host: &str,
    port: u16,
    token: &[u8],
    body: &[u8],
    timeout: Duration,
    retries: usize,
    total_timeout: Duration,
) -> EmitOutcome {
    let wall_deadline = Instant::now() + total_timeout;
    let attempts = retries.saturating_add(1).min(10);
    let mut last_status = None;
    for attempt in 1..=attempts {
        let Some(remaining) = wall_deadline
            .checked_duration_since(Instant::now())
            .filter(|remaining| !remaining.is_zero())
        else {
            break;
        };
        let attempt_timeout = timeout.min(remaining);
        match post_once(host, port, token, body, attempt_timeout) {
            Ok((200, _retry_after, body)) => {
                return EmitOutcome {
                    attempts: attempt,
                    status: Some(200),
                    body: Some(body),
                }
            }
            Ok((status, _retry_after, _body)) if (400..500).contains(&status) && status != 429 => {
                return EmitOutcome {
                    attempts: attempt,
                    status: Some(status),
                    body: None,
                }
            }
            Ok((status, retry_after, _body)) => {
                last_status = Some(status);
                if attempt == attempts {
                    return EmitOutcome {
                        attempts: attempt,
                        status: Some(status),
                        body: None,
                    };
                }
                let Some(remaining) = wall_deadline
                    .checked_duration_since(Instant::now())
                    .filter(|remaining| !remaining.is_zero())
                else {
                    break;
                };
                let backoff = Duration::from_millis(retry_backoff_ms(attempt, retry_after));
                let backoff = backoff.min(remaining);
                if backoff.is_zero() {
                    break;
                }
                std::thread::sleep(backoff);
            }
            Err(_) => {
                if attempt == attempts {
                    return EmitOutcome {
                        attempts: attempt,
                        status: None,
                        body: None,
                    };
                }
                let Some(remaining) = wall_deadline
                    .checked_duration_since(Instant::now())
                    .filter(|remaining| !remaining.is_zero())
                else {
                    break;
                };
                let backoff = Duration::from_millis(retry_backoff_ms(attempt, None)).min(remaining);
                if backoff.is_zero() {
                    break;
                }
                std::thread::sleep(backoff);
            }
        }
    }
    EmitOutcome {
        attempts,
        status: last_status,
        body: None,
    }
}

pub fn parse_input_events(text: &str) -> Result<Vec<Value>, TraceError> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    if let Ok(value) = crate::json::parse_strict(trimmed.as_bytes()) {
        if let Value::Object(_) = value {
            return Ok(vec![value]);
        }
    }
    let mut events = Vec::new();
    for line in trimmed.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let value =
            crate::json::parse_strict(line.as_bytes()).map_err(|_| TraceError::InvalidJson)?;
        if !matches!(value, Value::Object(_)) {
            return Err(TraceError::Rejected("emit input must contain JSON objects"));
        }
        events.push(value);
    }
    Ok(events)
}

pub fn encode_batch(events: &[Value]) -> Result<Vec<u8>, TraceError> {
    let mut out = String::new();
    for event in events {
        out.push_str(&crate::canonical::canonical_json(event)?);
        out.push('\n');
    }
    Ok(out.into_bytes())
}

#[allow(dead_code)]
fn _context_value_hint(_: ContextValue, _: &BTreeMap<String, String>) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_is_bounded_and_respects_retry_after() {
        assert_eq!(retry_backoff_ms(1, None), 100);
        assert_eq!(retry_backoff_ms(2, Some(50)), 200);
        assert_eq!(retry_backoff_ms(1, Some(5000)), 1000);
    }

    #[test]
    fn caller_event_id_validation() {
        assert!(valid_caller_event_id("abcdef0123456789"));
        assert!(valid_caller_event_id("abcdef0123456789abcdef0123456789"));
        assert!(valid_caller_event_id(
            "12345678-1234-1234-1234-123456789abc"
        ));
        assert!(!valid_caller_event_id("custom-id-must-be-replaced"));
        assert!(!valid_caller_event_id(""));
    }
}
