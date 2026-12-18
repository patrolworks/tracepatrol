//! Local loopback-only OTLP/HTTP receiver with mandatory local bearer token,
//! pre-auth queue/budget limits, bounded gzip, JSON/protobuf decoding and trace/1 persistence.

use std::collections::BTreeMap;
use std::collections::VecDeque;
use std::convert::Infallible;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use bytes::Bytes;
use flate2::bufread::GzDecoder;
use http::header::{
    AUTHORIZATION, CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_TYPE, HOST, ORIGIN, RETRY_AFTER,
    TRANSFER_ENCODING,
};
use http::{HeaderMap, HeaderValue, Method, Request, Response, StatusCode};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use prost::Message as ProstMessage;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::net::TcpListener;
use tokio::sync::Semaphore;
use zeroize::{Zeroize, Zeroizing};

use crate::config::AllowConfig;
use crate::correlation::{
    context_to_json, header_key, is_context_key, normalize_json_attr_context,
    normalize_string_context, resolve_layers, ContextValue, CONTEXT_KEYS,
};
use crate::error::TraceError;
use crate::fsutil::{
    ensure_private_file, set_file_0600, validate_managed_file, validate_state_dir,
};
use crate::otlp::model::ContextLayer;
use crate::profile::{self, ProfileCounters};
use crate::store::Writer;

use super::generated::opentelemetry::proto::collector::logs::v1::{
    ExportLogsPartialSuccess, ExportLogsServiceResponse,
};
use super::generated::opentelemetry::proto::collector::metrics::v1::{
    ExportMetricsPartialSuccess, ExportMetricsServiceResponse,
};
use super::generated::opentelemetry::proto::collector::trace::v1::{
    ExportTracePartialSuccess, ExportTraceServiceResponse,
};
use super::json;
use super::model::*;
use super::proto;
use crate::json::parse_strict;
use crate::trace1::{normalize_value as normalize_trace_value, IngestMode};
use serde_json::Value;

pub const TOKEN_FILE: &str = "auth.token";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MediaType {
    Json,
    Protobuf,
}

impl MediaType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Json => "application/json",
            Self::Protobuf => "application/x-protobuf",
        }
    }
}

pub struct ServerConfig {
    pub state_dir: PathBuf,
    pub allow: AllowConfig,
    pub token: Zeroizing<Vec<u8>>,
    pub default_pair: Option<(String, String)>,
    pub limits: Limits,
    pub bind_host: String,
}

impl ServerConfig {
    pub fn new(
        state_dir: PathBuf,
        allow: AllowConfig,
        token: Vec<u8>,
        default_pair: Option<(String, String)>,
        limits: Limits,
        bind_host: String,
    ) -> Self {
        Self {
            state_dir,
            allow,
            token: Zeroizing::new(token),
            default_pair,
            limits,
            bind_host,
        }
    }

    pub fn validate(&self) -> Result<(), TraceError> {
        if self.bind_host != "127.0.0.1" && self.bind_host != "::1" {
            return Err(TraceError::InvalidConfig(
                "bind must be literal loopback 127.0.0.1 or ::1",
            ));
        }
        self.limits.validate_lowered()?;
        if self.token.is_empty() || self.token.len() > 4096 {
            return Err(TraceError::InvalidConfig("invalid local auth token"));
        }
        if let Some((project, repository)) = &self.default_pair {
            if crate::config::validate_slug(project).is_err()
                || crate::config::validate_slug(repository).is_err()
                || self.allow.require_pair(project, repository).is_err()
            {
                return Err(TraceError::InvalidConfig(
                    "default project/repository must be an allowed pair",
                ));
            }
        }
        Ok(())
    }
}

pub fn generate_token(state_dir: &Path, rotate: bool) -> Result<(), TraceError> {
    validate_state_dir(state_dir, true)?;
    let path = state_dir.join(TOKEN_FILE);
    let existed = validate_managed_file(&path, false)?;
    if existed && !rotate {
        return Err(TraceError::Conflict("auth token already exists"));
    }
    let mut random = [0u8; 32];
    getrandom::fill(&mut random).map_err(|_| TraceError::Io)?;
    let token = Zeroizing::new(hex::encode(random));
    random.zeroize();
    if existed {
        let mut nonce = [0u8; 8];
        getrandom::fill(&mut nonce).map_err(|_| TraceError::Io)?;
        let temp = state_dir.join(format!(
            ".auth-token-{}-{}.tmp",
            std::process::id(),
            hex::encode(nonce)
        ));
        let result = (|| -> Result<(), TraceError> {
            ensure_private_file(&temp, true)?;
            std::fs::write(&temp, token.as_bytes()).map_err(|_| TraceError::Io)?;
            set_file_0600(&temp)?;
            std::fs::rename(&temp, &path).map_err(|_| TraceError::Io)?;
            Ok(())
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(&temp);
        }
        result?;
    } else {
        ensure_private_file(&path, true)?;
        std::fs::write(&path, token.as_bytes()).map_err(|_| TraceError::Io)?;
        set_file_0600(&path)?;
    }
    Ok(())
}

pub fn load_token(state_dir: &Path) -> Result<Zeroizing<Vec<u8>>, TraceError> {
    validate_state_dir(state_dir, false)?;
    let path = state_dir.join(TOKEN_FILE);
    validate_managed_file(&path, true)?;
    let raw = Zeroizing::new(std::fs::read(&path).map_err(|_| TraceError::Io)?);
    if raw.len() > 4096 {
        return Err(TraceError::InvalidConfig("auth token file too large"));
    }
    let start = raw
        .iter()
        .position(|byte| !byte.is_ascii_whitespace())
        .unwrap_or(raw.len());
    let end = raw
        .iter()
        .rposition(|byte| !byte.is_ascii_whitespace())
        .map(|index| index + 1)
        .unwrap_or(start);
    let trimmed = &raw[start..end];
    if trimmed.is_empty()
        || trimmed
            .iter()
            .any(|byte| byte.is_ascii_whitespace() || byte.is_ascii_control())
    {
        return Err(TraceError::InvalidConfig("invalid local auth token"));
    }
    Ok(Zeroizing::new(trimmed.to_vec()))
}

struct Budget {
    used: AtomicUsize,
    limit: usize,
}

impl Budget {
    fn try_reserve(&self, bytes: usize) -> bool {
        let mut current = self.used.load(Ordering::Relaxed);
        loop {
            let Some(next) = current.checked_add(bytes) else {
                return false;
            };
            if next > self.limit {
                return false;
            }
            match self.used.compare_exchange_weak(
                current,
                next,
                Ordering::AcqRel,
                Ordering::Relaxed,
            ) {
                Ok(_) => return true,
                Err(observed) => current = observed,
            }
        }
    }

    fn release(&self, bytes: usize) {
        self.used.fetch_sub(bytes, Ordering::AcqRel);
    }
}

struct BudgetGuard {
    budget: Arc<Budget>,
    reserved: usize,
}

impl BudgetGuard {
    fn new(budget: Arc<Budget>, bytes: usize) -> Option<Self> {
        budget.try_reserve(bytes).then_some(Self {
            budget,
            reserved: bytes,
        })
    }

    fn reserve(&mut self, bytes: usize) -> bool {
        if self.budget.try_reserve(bytes) {
            self.reserved += bytes;
            true
        } else {
            false
        }
    }

    fn release(&mut self, bytes: usize) {
        let amount = bytes.min(self.reserved);
        self.reserved -= amount;
        self.budget.release(amount);
    }
}

impl Drop for BudgetGuard {
    fn drop(&mut self) {
        if self.reserved > 0 {
            self.budget.release(self.reserved);
        }
    }
}

struct Inner {
    allow: AllowConfig,
    token: Zeroizing<Vec<u8>>,
    default_pair: Option<(String, String)>,
    limits: Limits,
    bind_host: String,
    bind_port: u16,
    writer: Arc<Mutex<Writer>>,
    active: Arc<Semaphore>,
    queue: Arc<Semaphore>,
    budget: Arc<Budget>,
    counters: Arc<ProfileCounters>,
}

#[derive(Clone, Copy)]
struct HttpError {
    media: MediaType,
    status: StatusCode,
    grpc_code: i32,
    message: &'static str,
    retry_after: bool,
    /// Optional fixed typed discriminator (`error.code`) for JSON bodies; never carries input.
    discriminator: Option<&'static str>,
}

impl HttpError {
    fn new(media: MediaType, status: StatusCode, grpc_code: i32, message: &'static str) -> Self {
        Self {
            media,
            status,
            grpc_code,
            message,
            retry_after: false,
            discriminator: None,
        }
    }

    fn retry(mut self) -> Self {
        self.retry_after = true;
        self
    }
}

fn bad_request(media: MediaType, message: &'static str) -> HttpError {
    HttpError::new(media, StatusCode::BAD_REQUEST, 3, message)
}

/// R6.3.1 typed idempotency conflict on `/v1/trace`: status 400 (atomic, zero persistence) with
/// a fixed `error.code="conflict"` discriminator; no id/payload/secret is echoed.
fn idempotency_conflict() -> HttpError {
    let mut error = bad_request(MediaType::Json, "idempotency conflict");
    error.discriminator = Some("conflict");
    error
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ContentEncoding {
    Identity,
    Gzip,
}

fn header_bytes(headers: &HeaderMap) -> usize {
    headers
        .iter()
        .map(|(name, value)| name.as_str().len() + value.as_bytes().len())
        .sum()
}

fn parse_media_type(headers: &HeaderMap) -> Option<MediaType> {
    let mut values = headers.get_all(CONTENT_TYPE).iter();
    let first = values.next()?;
    if values.next().is_some() {
        return None;
    }
    match first.to_str().ok()?.trim() {
        "application/json" => Some(MediaType::Json),
        "application/x-protobuf" => Some(MediaType::Protobuf),
        _ => None,
    }
}

fn media_hint(headers: &HeaderMap) -> MediaType {
    parse_media_type(headers).unwrap_or(MediaType::Json)
}

fn parse_content_encoding(headers: &HeaderMap) -> Result<ContentEncoding, ()> {
    let values: Vec<&HeaderValue> = headers.get_all(CONTENT_ENCODING).iter().collect();
    if values.is_empty() {
        return Ok(ContentEncoding::Identity);
    }
    if values.len() != 1 {
        return Err(());
    }
    let text = values[0].to_str().map_err(|_| ())?.trim();
    if text.eq_ignore_ascii_case("identity") {
        Ok(ContentEncoding::Identity)
    } else if text.eq_ignore_ascii_case("gzip") {
        Ok(ContentEncoding::Gzip)
    } else {
        Err(())
    }
}

fn parse_content_length(headers: &HeaderMap, max_wire: usize) -> Result<Option<usize>, HttpError> {
    let values: Vec<&HeaderValue> = headers.get_all(CONTENT_LENGTH).iter().collect();
    if values.is_empty() {
        return Ok(None);
    }
    if values.len() != 1 {
        return Err(bad_request(MediaType::Json, "ambiguous content length").with_media(headers));
    }
    let text = values[0]
        .to_str()
        .map_err(|_| bad_request(MediaType::Json, "invalid content length").with_media(headers))?;
    if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(bad_request(MediaType::Json, "invalid content length").with_media(headers));
    }
    let length = text
        .parse::<u64>()
        .map_err(|_| bad_request(MediaType::Json, "invalid content length").with_media(headers))?;
    if length > max_wire as u64 {
        return Err(HttpError::new(
            media_hint(headers),
            StatusCode::PAYLOAD_TOO_LARGE,
            8,
            "body too large",
        )
        .with_media(headers));
    }
    Ok(Some(length as usize))
}

impl HttpError {
    fn with_media(mut self, headers: &HeaderMap) -> Self {
        self.media = media_hint(headers);
        self
    }
}

fn validate_transfer_encoding(headers: &HeaderMap, has_length: bool) -> Result<(), HttpError> {
    let values: Vec<&HeaderValue> = headers.get_all(TRANSFER_ENCODING).iter().collect();
    if values.is_empty() {
        return Ok(());
    }
    if has_length || values.len() != 1 {
        return Err(bad_request(
            media_hint(headers),
            "ambiguous transfer encoding",
        ));
    }
    let text = values[0]
        .to_str()
        .map_err(|_| bad_request(media_hint(headers), "invalid transfer encoding"))?
        .trim();
    if text.eq_ignore_ascii_case("chunked") {
        Ok(())
    } else {
        Err(bad_request(
            media_hint(headers),
            "invalid transfer encoding",
        ))
    }
}

fn valid_host(headers: &HeaderMap, bind_host: &str, bind_port: u16) -> bool {
    let Some(value) = headers.get(HOST) else {
        return false;
    };
    let Ok(text) = value.to_str() else {
        return false;
    };
    let text = text.trim();
    let (host, port) = if bind_host == "::1" {
        let Some(rest) = text.strip_prefix('[') else {
            return false;
        };
        let Some((host, rest)) = rest.split_once(']') else {
            return false;
        };
        if host != "::1" {
            return false;
        }
        if rest.is_empty() {
            ("::1", None)
        } else if let Some(port) = rest.strip_prefix(':') {
            ("::1", Some(port))
        } else {
            return false;
        }
    } else {
        match text.split_once(':') {
            Some((host, port)) => (host, Some(port)),
            None => (text, None),
        }
    };
    if host != bind_host {
        return false;
    }
    match port {
        None => true,
        Some(port) => {
            !port.is_empty()
                && port.bytes().all(|byte| byte.is_ascii_digit())
                && port.parse::<u16>().ok() == Some(bind_port)
        }
    }
}

fn token_matches(expected: &[u8], authorization: &[u8]) -> bool {
    let Some(candidate) = authorization.strip_prefix(b"Bearer ") else {
        return false;
    };
    let candidate = Zeroizing::new(candidate.to_vec());
    let mut expected_hash = Sha256::new();
    expected_hash.update(expected);
    let expected_hash = expected_hash.finalize();
    let mut candidate_hash = Sha256::new();
    candidate_hash.update(candidate.as_slice());
    let candidate_hash = candidate_hash.finalize();
    bool::from(expected_hash.ct_eq(&candidate_hash))
}

fn auth_ok(headers: &HeaderMap, expected: &[u8]) -> bool {
    let values: Vec<&HeaderValue> = headers.get_all(AUTHORIZATION).iter().collect();
    if values.len() != 1 {
        return false;
    }
    values[0]
        .to_str()
        .map(|value| token_matches(expected, value.as_bytes()))
        .unwrap_or(false)
}

fn decode_gzip(
    wire: &[u8],
    limits: &Limits,
    guard: &mut BudgetGuard,
) -> Result<Vec<u8>, HttpError> {
    let mut decoder = GzDecoder::new(wire);
    let mut output = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        if !guard.reserve(chunk.len()) {
            return Err(HttpError::new(
                MediaType::Json,
                StatusCode::SERVICE_UNAVAILABLE,
                14,
                "byte budget exhausted",
            )
            .retry());
        }
        let read = decoder
            .read(&mut chunk)
            .map_err(|_| bad_request(MediaType::Json, "invalid gzip body"))?;
        let unused = chunk.len() - read;
        if unused > 0 {
            guard.release(unused);
        }
        if read == 0 {
            break;
        }
        if output.len().saturating_add(read) > limits.max_uncompressed_bytes {
            return Err(HttpError::new(
                MediaType::Json,
                StatusCode::PAYLOAD_TOO_LARGE,
                8,
                "expanded body too large",
            ));
        }
        output.extend_from_slice(&chunk[..read]);
    }
    if !decoder.into_inner().is_empty() {
        return Err(bad_request(
            MediaType::Json,
            "invalid gzip member/trailing data",
        ));
    }
    Ok(output)
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct RpcStatus {
    #[prost(int32, tag = "1")]
    pub code: i32,
    #[prost(string, tag = "2")]
    pub message: String,
}

fn error_response(error: HttpError) -> Response<Full<Bytes>> {
    let body = match error.media {
        MediaType::Json => match error.discriminator {
            None => serde_json::json!({
                "code": error.grpc_code,
                "message": error.message,
            }),
            Some(code) => serde_json::json!({
                "code": error.grpc_code,
                "message": error.message,
                "error": {"code": code},
            }),
        }
        .to_string()
        .into_bytes(),
        MediaType::Protobuf => RpcStatus {
            code: error.grpc_code,
            message: error.message.to_string(),
        }
        .encode_to_vec(),
    };
    let mut builder = Response::builder()
        .status(error.status)
        .header(CONTENT_TYPE, error.media.as_str())
        .header(CONTENT_LENGTH, body.len().to_string())
        .header("connection", "close");
    if error.retry_after {
        builder = builder.header(RETRY_AFTER, "1");
    }
    builder
        .body(Full::new(Bytes::from(body)))
        .unwrap_or_else(|_| Response::new(Full::new(Bytes::new())))
}

fn build_success_body(signal: Signal, rejected: u64, media: MediaType) -> Vec<u8> {
    if rejected == 0 {
        return match media {
            MediaType::Json => b"{}".to_vec(),
            MediaType::Protobuf => Vec::new(),
        };
    }
    match media {
        MediaType::Json => {
            let (key, value) = match signal {
                Signal::Logs => (
                    "partialSuccess",
                    ("rejectedLogRecords", rejected.to_string()),
                ),
                Signal::Traces => ("partialSuccess", ("rejectedSpans", rejected.to_string())),
                Signal::Metrics => (
                    "partialSuccess",
                    ("rejectedDataPoints", rejected.to_string()),
                ),
            };
            let mut inner = serde_json::Map::new();
            inner.insert(value.0.to_string(), serde_json::Value::String(value.1));
            let mut root = serde_json::Map::new();
            root.insert(key.to_string(), serde_json::Value::Object(inner));
            serde_json::Value::Object(root).to_string().into_bytes()
        }
        MediaType::Protobuf => match signal {
            Signal::Logs => ExportLogsServiceResponse {
                partial_success: Some(ExportLogsPartialSuccess {
                    rejected_log_records: rejected as i64,
                    error_message: String::new(),
                }),
            }
            .encode_to_vec(),
            Signal::Traces => ExportTraceServiceResponse {
                partial_success: Some(ExportTracePartialSuccess {
                    rejected_spans: rejected as i64,
                    error_message: String::new(),
                }),
            }
            .encode_to_vec(),
            Signal::Metrics => ExportMetricsServiceResponse {
                partial_success: Some(ExportMetricsPartialSuccess {
                    rejected_data_points: rejected as i64,
                    error_message: String::new(),
                }),
            }
            .encode_to_vec(),
        },
    }
}

fn check_success_body(
    signal: Signal,
    rejected: u64,
    media: MediaType,
    max_response: usize,
) -> Result<Vec<u8>, HttpError> {
    let body = build_success_body(signal, rejected, media);
    if body.len() > max_response {
        return Err(HttpError::new(
            media,
            StatusCode::SERVICE_UNAVAILABLE,
            8,
            "response too large",
        )
        .retry());
    }
    Ok(body)
}

fn success_response(media: MediaType, body: Vec<u8>) -> Response<Full<Bytes>> {
    Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, media.as_str())
        .header(CONTENT_LENGTH, body.len().to_string())
        .body(Full::new(Bytes::from(body)))
        .unwrap_or_else(|_| Response::new(Full::new(Bytes::new())))
}

fn parse_context_headers(headers: &HeaderMap) -> ContextLayer {
    let mut layer: ContextLayer = BTreeMap::new();
    for name in headers.keys() {
        if let Some(key) = header_key(name.as_str()) {
            let values: Vec<&HeaderValue> = headers.get_all(name).iter().collect();
            let value = if values.len() == 1 {
                values[0]
                    .to_str()
                    .ok()
                    .and_then(|text| normalize_string_context(key, text))
            } else {
                None
            };
            layer.insert(key.to_string(), value);
        }
    }
    layer
}

/// R6.3.1: a profile event must not get a harness mapped from an unknown header value to
/// `other`; true when `X-Tracepatrol-Harness` is absent or exactly one known enum value.
fn header_harness_exact(headers: &HeaderMap) -> bool {
    let values: Vec<&HeaderValue> = headers.get_all("x-tracepatrol-harness").iter().collect();
    match values.as_slice() {
        [] => true,
        [value] => value
            .to_str()
            .is_ok_and(crate::profile::valid_harness_exact),
        _ => false,
    }
}

fn parse_header_pair(
    headers: &HeaderMap,
    allow: &AllowConfig,
) -> Result<Option<(String, String)>, ()> {
    let project_values: Vec<&HeaderValue> =
        headers.get_all("x-tracepatrol-project").iter().collect();
    let repo_values: Vec<&HeaderValue> =
        headers.get_all("x-tracepatrol-repository").iter().collect();
    if project_values.is_empty() && repo_values.is_empty() {
        return Ok(None);
    }
    if project_values.len() != 1 || repo_values.len() != 1 {
        return Err(());
    }
    let project = project_values[0].to_str().map_err(|_| ())?;
    let repository = repo_values[0].to_str().map_err(|_| ())?;
    crate::config::validate_slug(project).map_err(|_| ())?;
    crate::config::validate_slug(repository).map_err(|_| ())?;
    allow.require_pair(project, repository).map_err(|_| ())?;
    Ok(Some((project.to_string(), repository.to_string())))
}

fn is_ndjson_content_type(headers: &HeaderMap) -> bool {
    let mut values = headers.get_all(CONTENT_TYPE).iter();
    let Some(first) = values.next() else {
        return false;
    };
    if values.next().is_some() {
        return false;
    }
    first
        .to_str()
        .map(|value| value.trim() == "application/x-ndjson")
        .unwrap_or(false)
}

fn validate_trace_value_limits(
    value: &serde_json::Value,
    limits: &Limits,
    depth: usize,
) -> Result<(), NormalizeError> {
    if depth > limits.max_depth {
        return Err(NormalizeError);
    }
    match value {
        serde_json::Value::String(text) => check_string(text, limits),
        serde_json::Value::Array(items) => {
            for item in items {
                validate_trace_value_limits(item, limits, depth + 1)?;
            }
            Ok(())
        }
        serde_json::Value::Object(map) => {
            for (key, child) in map {
                check_string(key, limits)?;
                validate_trace_value_limits(child, limits, depth + 1)?;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

fn event_context_layer(value: &serde_json::Value) -> Result<ContextLayer, ()> {
    let Some(obj) = value.as_object() else {
        return Err(());
    };
    let mut layer: ContextLayer = BTreeMap::new();
    if let Some(serde_json::Value::Object(attrs)) = obj.get("attributes") {
        for (key, raw) in attrs {
            if is_context_key(key) {
                layer.insert(key.clone(), normalize_json_attr_context(key, raw));
            }
        }
    }
    for (field, key) in [
        ("harness", "tracepatrol.harness"),
        ("actor", "tracepatrol.actor"),
    ] {
        if let Some(raw) = obj.get(field) {
            let normalized = raw
                .as_str()
                .and_then(|text| normalize_string_context(key, text));
            match layer.get(key) {
                Some(existing) => {
                    if existing != &normalized {
                        if existing.is_none() || normalized.is_none() {
                            layer.insert(key.to_string(), None);
                        } else {
                            return Err(());
                        }
                    }
                }
                None => {
                    layer.insert(key.to_string(), normalized);
                }
            }
        }
    }
    Ok(layer)
}

fn apply_trace_context(
    value: serde_json::Value,
    header_context: &ContextLayer,
) -> Result<serde_json::Value, ()> {
    let event_layer = event_context_layer(&value)?;
    let resolved = resolve_layers(&[&event_layer, header_context])?;
    let serde_json::Value::Object(mut obj) = value else {
        return Err(());
    };
    let had_attrs = obj.contains_key("attributes");
    let mut attrs = match obj.remove("attributes") {
        Some(serde_json::Value::Object(map)) => map,
        _ => serde_json::Map::new(),
    };
    for key in CONTEXT_KEYS {
        attrs.remove(*key);
    }
    for (key, value) in &resolved {
        match key.as_str() {
            "tracepatrol.harness" => {
                if let ContextValue::Text(harness) = value {
                    obj.insert(
                        "harness".to_string(),
                        serde_json::Value::String(harness.clone()),
                    );
                }
            }
            "tracepatrol.actor" => {
                if let ContextValue::Text(actor) = value {
                    obj.insert(
                        "actor".to_string(),
                        serde_json::Value::String(actor.clone()),
                    );
                }
            }
            _ => {
                attrs.insert(key.clone(), context_to_json(value));
            }
        }
    }
    obj.remove("harness");
    obj.remove("actor");
    if let Some(ContextValue::Text(harness)) = resolved.get("tracepatrol.harness") {
        obj.insert(
            "harness".to_string(),
            serde_json::Value::String(harness.clone()),
        );
    }
    if let Some(ContextValue::Text(actor)) = resolved.get("tracepatrol.actor") {
        obj.insert(
            "actor".to_string(),
            serde_json::Value::String(actor.clone()),
        );
    }
    if had_attrs || !attrs.is_empty() {
        obj.insert("attributes".to_string(), serde_json::Value::Object(attrs));
    }
    Ok(serde_json::Value::Object(obj))
}

fn trace_counts_body(accepted: usize, duplicates: usize) -> Vec<u8> {
    serde_json::json!({"accepted": accepted, "duplicates": duplicates})
        .to_string()
        .into_bytes()
}

async fn handle_trace_ndjson(
    inner: Arc<Inner>,
    payload: &[u8],
    header_context: &ContextLayer,
    header_exact: bool,
    deadline: Instant,
) -> Result<Response<Full<Bytes>>, HttpError> {
    let text = std::str::from_utf8(payload)
        .map_err(|_| bad_request(MediaType::Json, "invalid request"))?;
    let mut events = Vec::new();
    let mut line_count = 0usize;
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        line_count += 1;
        if line_count > inner.limits.max_records {
            return Err(bad_request(MediaType::Json, "request limit exceeded"));
        }
        let value = parse_strict(line.as_bytes())
            .map_err(|_| bad_request(MediaType::Json, "invalid request"))?;
        validate_trace_value_limits(&value, &inner.limits, 1)
            .map_err(|_| bad_request(MediaType::Json, "request limit exceeded"))?;
        if let Some(attrs) = value
            .get("attributes")
            .and_then(serde_json::Value::as_object)
        {
            if attrs.len() > inner.limits.max_attrs {
                return Err(bad_request(MediaType::Json, "request limit exceeded"));
            }
        }
        // R6.3.1: validate a profile event on its RAW attributes before context resolution
        // (which would silently drop e.g. an invalid run_id); violations never reach the generic
        // path and are counted with a fixed reason (no value echo).
        if let Some(obj) = value.as_object() {
            if profile::is_profile_event(obj) {
                if let Err(reason) = profile::check_raw(obj, false, true)
                    .and_then(|()| profile::check_context_layers([header_context]))
                    .and(if header_exact {
                        Ok(())
                    } else {
                        Err(profile::ProfileReason::ShapeInvalid)
                    })
                {
                    inner.counters.record(reason);
                    return Err(bad_request(MediaType::Json, "invalid trace event"));
                }
            }
        }
        let value = apply_trace_context(value, header_context)
            .map_err(|_| bad_request(MediaType::Json, "context conflict"))?;
        let Value::Object(obj) = &value else {
            return Err(bad_request(MediaType::Json, "invalid request"));
        };
        let project = obj
            .get("project")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .to_string();
        let repository = obj
            .get("repository")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .to_string();
        let event = normalize_trace_value(
            value,
            &inner.allow,
            IngestMode::Common,
            Some((project.as_str(), repository.as_str())),
        )
        .map_err(|error| {
            if let Some(reason) = error.profile_reason() {
                inner.counters.record(reason);
            }
            bad_request(MediaType::Json, "invalid trace event")
        })?;
        events.push(event);
    }
    if events.is_empty() {
        let body = trace_counts_body(0, 0);
        if body.len() > inner.limits.max_response_bytes {
            return Err(HttpError::new(
                MediaType::Json,
                StatusCode::SERVICE_UNAVAILABLE,
                8,
                "response too large",
            )
            .retry());
        }
        return Ok(success_response(MediaType::Json, body));
    }
    let max_body_len = (0..=events.len())
        .map(|accepted| trace_counts_body(accepted, events.len() - accepted).len())
        .max()
        .unwrap_or(0);
    if max_body_len > inner.limits.max_response_bytes {
        return Err(HttpError::new(
            MediaType::Json,
            StatusCode::SERVICE_UNAVAILABLE,
            8,
            "response too large",
        )
        .retry());
    }
    if Instant::now() >= deadline {
        return Err(HttpError::new(
            MediaType::Json,
            StatusCode::SERVICE_UNAVAILABLE,
            14,
            "deadline exceeded",
        )
        .retry());
    }
    let writer = Arc::clone(&inner.writer);
    let events_for_writer = events;
    let expected_lines = events_for_writer.len();
    let storage_result = tokio::task::spawn_blocking(move || {
        let mut writer = writer.lock().map_err(|_| TraceError::Database)?;
        writer.ingest_batch_with_deadline(&events_for_writer, Some(deadline))
    })
    .await
    .unwrap_or(Err(TraceError::Database));
    match storage_result {
        Ok(summary) => {
            let accepted = summary.accepted + summary.merged;
            let duplicates = summary.replayed;
            debug_assert_eq!(accepted + duplicates, expected_lines);
            let _ = expected_lines;
            inner.counters.record_ingest(accepted, duplicates);
            Ok(success_response(
                MediaType::Json,
                trace_counts_body(accepted, duplicates),
            ))
        }
        Err(TraceError::Timeout)
        | Err(TraceError::StorageBusy)
        | Err(TraceError::StorageFull)
        | Err(TraceError::Locked)
        | Err(TraceError::Database)
        | Err(TraceError::Io)
        | Err(TraceError::NotFound) => Err(HttpError::new(
            MediaType::Json,
            StatusCode::SERVICE_UNAVAILABLE,
            14,
            "storage unavailable",
        )
        .retry()),
        Err(error) if error.is_idempotency_conflict() => {
            inner.counters.record_conflict();
            Err(idempotency_conflict())
        }
        Err(_) => Err(bad_request(MediaType::Json, "storage rejected request")),
    }
}

async fn handle_inner(
    inner: Arc<Inner>,
    req: Request<Incoming>,
) -> Result<Response<Full<Bytes>>, HttpError> {
    let (parts, body) = req.into_parts();
    let headers = parts.headers;
    let path = parts.uri.path();
    let trace_endpoint = path == "/v1/trace";
    let media_hint = if trace_endpoint {
        MediaType::Json
    } else {
        media_hint(&headers)
    };
    if header_bytes(&headers) > inner.limits.max_header_bytes {
        return Err(HttpError::new(
            media_hint,
            StatusCode::REQUEST_HEADER_FIELDS_TOO_LARGE,
            3,
            "headers too large",
        ));
    }
    let method = parts.method;
    if path == "/v1/preflight" {
        return handle_preflight(&inner, &headers, &method, parts.uri.query()).await;
    }
    if matches!(
        path,
        "/healthz" | "/readyz" | "/capabilities" | "/v1/profile/counters"
    ) {
        if !valid_host(&headers, &inner.bind_host, inner.bind_port) {
            return Err(HttpError::new(
                media_hint,
                StatusCode::FORBIDDEN,
                7,
                "invalid host",
            ));
        }
        if headers.contains_key(ORIGIN) {
            return Err(HttpError::new(
                media_hint,
                StatusCode::FORBIDDEN,
                7,
                "origin forbidden",
            ));
        }
        if method != Method::GET {
            return Err(HttpError::new(
                media_hint,
                StatusCode::METHOD_NOT_ALLOWED,
                12,
                "method not allowed",
            ));
        }
        let text: Bytes = match path {
            "/healthz" => Bytes::from_static(b"{\"status\":\"ok\"}"),
            "/readyz" => Bytes::from_static(b"{\"status\":\"ready\"}"),
            // Static capability document: no config, limits, token or counters.
            "/capabilities" => Bytes::from(profile::capabilities_json().to_string()),
            // Sanitized fixed-key counters (counts only; no values/config/token).
            _ => Bytes::from(inner.counters.to_json().to_string()),
        };
        // healthz/readyz stay byte/behavior identical (never capped); new GETs honor the cap.
        if !matches!(path, "/healthz" | "/readyz") && text.len() > inner.limits.max_response_bytes {
            return Err(HttpError::new(
                media_hint,
                StatusCode::SERVICE_UNAVAILABLE,
                8,
                "response too large",
            )
            .retry());
        }
        return Ok(Response::builder()
            .status(StatusCode::OK)
            .header(CONTENT_TYPE, "application/json")
            .header(CONTENT_LENGTH, text.len().to_string())
            .body(Full::new(text))
            .unwrap());
    }
    let signal = if trace_endpoint {
        None
    } else {
        Some(match path {
            "/v1/logs" => Signal::Logs,
            "/v1/traces" => Signal::Traces,
            "/v1/metrics" => Signal::Metrics,
            _ => {
                return Err(HttpError::new(
                    media_hint,
                    StatusCode::NOT_FOUND,
                    5,
                    "not found",
                ))
            }
        })
    };
    if method != Method::POST {
        return Err(HttpError::new(
            media_hint,
            StatusCode::METHOD_NOT_ALLOWED,
            12,
            "method not allowed",
        ));
    }

    // Queue and active limits are enforced before authentication/body reading.
    let _queue_permit = inner.queue.clone().try_acquire_owned().map_err(|_| {
        HttpError::new(
            media_hint,
            StatusCode::TOO_MANY_REQUESTS,
            8,
            "server queue full",
        )
        .retry()
    })?;
    let _active_permit = tokio::time::timeout(
        Duration::from_millis(inner.limits.deadline_ms),
        inner.active.clone().acquire_owned(),
    )
    .await
    .map_err(|_| {
        HttpError::new(
            media_hint,
            StatusCode::SERVICE_UNAVAILABLE,
            14,
            "server busy",
        )
        .retry()
    })?
    .map_err(|_| {
        HttpError::new(
            media_hint,
            StatusCode::SERVICE_UNAVAILABLE,
            14,
            "server unavailable",
        )
        .retry()
    })?;

    let deadline = Instant::now() + Duration::from_millis(inner.limits.deadline_ms);
    if !valid_host(&headers, &inner.bind_host, inner.bind_port) {
        return Err(HttpError::new(
            media_hint,
            StatusCode::FORBIDDEN,
            7,
            "invalid host",
        ));
    }
    if headers.contains_key(ORIGIN) {
        return Err(HttpError::new(
            media_hint,
            StatusCode::FORBIDDEN,
            7,
            "origin forbidden",
        ));
    }
    if !auth_ok(&headers, &inner.token) {
        return Err(HttpError::new(
            media_hint,
            StatusCode::UNAUTHORIZED,
            16,
            "authentication required",
        ));
    }
    let media = if trace_endpoint {
        if !is_ndjson_content_type(&headers) {
            return Err(HttpError::new(
                MediaType::Json,
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                3,
                "unsupported content type",
            ));
        }
        MediaType::Json
    } else {
        parse_media_type(&headers).ok_or_else(|| {
            HttpError::new(
                MediaType::Json,
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                3,
                "unsupported content type",
            )
        })?
    };
    let encoding = parse_content_encoding(&headers).map_err(|_| {
        HttpError::new(
            media,
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            3,
            "unsupported content encoding",
        )
    })?;
    let content_length = parse_content_length(&headers, inner.limits.max_wire_bytes)
        .map_err(|error| HttpError { media, ..error })?;
    validate_transfer_encoding(&headers, content_length.is_some())
        .map_err(|error| HttpError { media, ..error })?;
    let header_pair = if trace_endpoint {
        None
    } else {
        Some(
            parse_header_pair(&headers, &inner.allow)
                .map_err(|_| bad_request(media, "invalid identification headers"))?,
        )
    };
    let header_context = parse_context_headers(&headers);
    let header_exact = header_harness_exact(&headers);

    let reserved = content_length.unwrap_or(inner.limits.max_wire_bytes);
    let mut guard = BudgetGuard::new(Arc::clone(&inner.budget), reserved).ok_or_else(|| {
        HttpError::new(
            media,
            StatusCode::SERVICE_UNAVAILABLE,
            14,
            "byte budget exhausted",
        )
        .retry()
    })?;

    let remaining = deadline.saturating_duration_since(Instant::now());
    let body_result = tokio::time::timeout(remaining, async {
        let mut wire = Vec::new();
        let mut stream = body;
        while let Some(frame) = stream.frame().await {
            let frame = frame.map_err(|_| bad_request(media, "invalid request body"))?;
            if let Ok(data) = frame.into_data() {
                if wire.len().saturating_add(data.len()) > inner.limits.max_wire_bytes {
                    return Err(HttpError::new(
                        media,
                        StatusCode::PAYLOAD_TOO_LARGE,
                        8,
                        "body too large",
                    ));
                }
                if content_length.is_some_and(|length| wire.len() + data.len() > length) {
                    return Err(bad_request(media, "content length mismatch"));
                }
                if wire.len() + data.len() > guard.reserved
                    && !guard.reserve(wire.len() + data.len() - guard.reserved)
                {
                    return Err(HttpError::new(
                        media,
                        StatusCode::SERVICE_UNAVAILABLE,
                        14,
                        "byte budget exhausted",
                    )
                    .retry());
                }
                wire.extend_from_slice(&data);
            }
        }
        Ok::<Vec<u8>, HttpError>(wire)
    })
    .await;
    let wire = match body_result {
        Err(_) => {
            return Err(HttpError::new(
                media,
                StatusCode::SERVICE_UNAVAILABLE,
                14,
                "deadline exceeded",
            )
            .retry())
        }
        Ok(Err(error)) => return Err(error),
        Ok(Ok(wire)) => wire,
    };
    let wire_len = wire.len();
    let payload = match encoding {
        ContentEncoding::Identity => wire,
        ContentEncoding::Gzip => {
            let mut gzip_error = None;
            let decoded = decode_gzip(&wire, &inner.limits, &mut guard).map_err(|mut error| {
                error.media = media;
                error
            });
            let decoded = match decoded {
                Ok(decoded) => decoded,
                Err(error) => {
                    gzip_error = Some(error);
                    Vec::new()
                }
            };
            if let Some(error) = gzip_error {
                return Err(error);
            }
            drop(wire);
            guard.release(wire_len);
            decoded
        }
    };

    if trace_endpoint {
        return handle_trace_ndjson(
            Arc::clone(&inner),
            &payload,
            &header_context,
            header_exact,
            deadline,
        )
        .await;
    }
    let signal = signal.ok_or_else(|| bad_request(media, "invalid request"))?;
    let request = match media {
        MediaType::Json => json::decode(signal, &payload, &inner.limits),
        MediaType::Protobuf => proto::decode(signal, &payload, &inner.limits),
    }
    .map_err(|_| bad_request(media, "invalid OTLP payload"))?;
    validate_request_limits(&request, &inner.limits)
        .map_err(|_| bad_request(media, "request limit exceeded"))?;
    let mut batch = normalize_request(
        request,
        &inner.allow,
        header_pair.as_ref().and_then(|pair| pair.as_ref()),
        inner.default_pair.as_ref(),
        &header_context,
    )
    .map_err(|_| bad_request(media, "invalid identification or record"))?;
    if !header_exact {
        // Unknown header harness would be mapped to `other`: not allowed for profile records.
        let before = batch.events.len();
        batch
            .events
            .retain(|event| !event.attributes.contains_key(crate::profile::KEY_PROFILE));
        let removed = before - batch.events.len();
        batch.rejected += removed as u64;
        batch.profile_rejects.extend(std::iter::repeat_n(
            profile::ProfileReason::ShapeInvalid,
            removed,
        ));
    }
    for reason in &batch.profile_rejects {
        inner.counters.record(*reason);
    }
    if !batch.had_records {
        let response_body = check_success_body(signal, 0, media, inner.limits.max_response_bytes)?;
        return Ok(success_response(media, response_body));
    }
    if batch.events.is_empty() {
        return Err(bad_request(media, "all records rejected"));
    }
    // Response size is decided before commit; after commit we never return a zero-effect error.
    let response_body = check_success_body(
        signal,
        batch.rejected,
        media,
        inner.limits.max_response_bytes,
    )?;
    if Instant::now() >= deadline {
        return Err(HttpError::new(
            media,
            StatusCode::SERVICE_UNAVAILABLE,
            14,
            "deadline exceeded",
        )
        .retry());
    }
    let writer = Arc::clone(&inner.writer);
    let events = batch.events;
    let storage_result = tokio::task::spawn_blocking(move || {
        let mut writer = writer.lock().map_err(|_| TraceError::Database)?;
        writer.ingest_batch_with_deadline(&events, Some(deadline))
    })
    .await
    .unwrap_or(Err(TraceError::Database));
    match storage_result {
        Ok(summary) => {
            inner
                .counters
                .record_ingest(summary.accepted + summary.merged, summary.replayed);
            Ok(success_response(media, response_body))
        }
        Err(TraceError::Timeout)
        | Err(TraceError::StorageBusy)
        | Err(TraceError::StorageFull)
        | Err(TraceError::Locked)
        | Err(TraceError::Database)
        | Err(TraceError::Io)
        | Err(TraceError::NotFound) => Err(HttpError::new(
            media,
            StatusCode::SERVICE_UNAVAILABLE,
            14,
            "storage unavailable",
        )
        .retry()),
        Err(_) => Err(bad_request(media, "storage rejected request")),
    }
}

/// Strict `project=<slug>&repository=<slug>` query: exactly these two keys once each, no
/// percent-encoding or extra keys.
fn parse_preflight_query(query: Option<&str>) -> Result<(String, String), ()> {
    let query = query.ok_or(())?;
    let mut project = None;
    let mut repository = None;
    for part in query.split('&') {
        let (key, value) = part.split_once('=').ok_or(())?;
        if value.contains('%') || value.contains('+') {
            return Err(());
        }
        let slot = match key {
            "project" => &mut project,
            "repository" => &mut repository,
            _ => return Err(()),
        };
        if slot.is_some() {
            return Err(());
        }
        crate::config::validate_slug(value).map_err(|_| ())?;
        *slot = Some(value.to_string());
    }
    Ok((project.ok_or(())?, repository.ok_or(())?))
}

/// `GET /v1/preflight?project=&repository=`: authenticated, read-only (never touches the
/// writer/store or sequence), loopback Host/Origin enforced, fixed response keys.
async fn handle_preflight(
    inner: &Arc<Inner>,
    headers: &HeaderMap,
    method: &Method,
    query: Option<&str>,
) -> Result<Response<Full<Bytes>>, HttpError> {
    let media = MediaType::Json;
    if method != Method::GET {
        return Err(HttpError::new(
            media,
            StatusCode::METHOD_NOT_ALLOWED,
            12,
            "method not allowed",
        ));
    }
    let _queue_permit = inner.queue.clone().try_acquire_owned().map_err(|_| {
        HttpError::new(media, StatusCode::TOO_MANY_REQUESTS, 8, "server queue full").retry()
    })?;
    if !valid_host(headers, &inner.bind_host, inner.bind_port) {
        return Err(HttpError::new(
            media,
            StatusCode::FORBIDDEN,
            7,
            "invalid host",
        ));
    }
    if headers.contains_key(ORIGIN) {
        return Err(HttpError::new(
            media,
            StatusCode::FORBIDDEN,
            7,
            "origin forbidden",
        ));
    }
    if !auth_ok(headers, &inner.token) {
        return Err(HttpError::new(
            media,
            StatusCode::UNAUTHORIZED,
            16,
            "authentication required",
        ));
    }
    let has_body = headers.contains_key(TRANSFER_ENCODING)
        || headers
            .get(CONTENT_LENGTH)
            .is_some_and(|value| value.as_bytes() != b"0");
    if has_body {
        return Err(bad_request(media, "invalid request"));
    }
    let (project, repository) =
        parse_preflight_query(query).map_err(|_| bad_request(media, "invalid request"))?;
    let pair_allowed = inner.allow.require_pair(&project, &repository).is_ok();
    let metric_names_allowed = profile::METRICS
        .iter()
        .all(|(name, _)| inner.allow.is_allowed_name(name));
    let body = serde_json::json!({
        "ready": pair_allowed && metric_names_allowed,
        "profile": profile::PROFILE,
        "capabilities": profile::CAPABILITIES,
        "pair_allowed": pair_allowed,
        "metric_names_allowed": metric_names_allowed,
    })
    .to_string();
    if body.len() > inner.limits.max_response_bytes {
        return Err(HttpError::new(
            media,
            StatusCode::SERVICE_UNAVAILABLE,
            8,
            "response too large",
        )
        .retry());
    }
    Ok(success_response(media, body.into_bytes()))
}

async fn handle_request(inner: Arc<Inner>, req: Request<Incoming>) -> Response<Full<Bytes>> {
    match handle_inner(inner, req).await {
        Ok(response) => response,
        Err(error) => error_response(error),
    }
}

pub async fn serve(listener: TcpListener, config: ServerConfig) -> Result<(), TraceError> {
    config.validate()?;
    let writer = Writer::open(&config.state_dir)?;
    let local = listener.local_addr().map_err(|_| TraceError::Io)?;
    let total_inflight = config.limits.max_active + config.limits.max_queued;
    let max_connections = config.limits.max_connections;
    let header_timeout = Duration::from_millis(config.limits.deadline_ms);
    let inner = Arc::new(Inner {
        allow: config.allow,
        token: config.token,
        default_pair: config.default_pair,
        limits: config.limits,
        bind_host: config.bind_host,
        bind_port: local.port(),
        writer: Arc::new(Mutex::new(writer)),
        active: Arc::new(Semaphore::new(config.limits.max_active)),
        queue: Arc::new(Semaphore::new(total_inflight)),
        budget: Arc::new(Budget {
            used: AtomicUsize::new(0),
            limit: config.limits.global_budget_bytes,
        }),
        counters: Arc::new(ProfileCounters::default()),
    });
    let mut connections: VecDeque<tokio::task::JoinHandle<()>> = VecDeque::new();
    loop {
        let (stream, _peer) = match listener.accept().await {
            Ok(connection) => connection,
            Err(_) => {
                tokio::time::sleep(Duration::from_millis(25)).await;
                continue;
            }
        };
        connections.retain(|handle| !handle.is_finished());
        if connections.len() >= max_connections {
            // Reject the new connection immediately without spawning a task or evicting any
            // existing (possibly keep-alive or in-flight) connection.
            drop(stream);
            continue;
        }
        let inner = Arc::clone(&inner);
        let handle = tokio::spawn(async move {
            let io = TokioIo::new(stream);
            let service = service_fn(move |req: Request<Incoming>| {
                let inner = Arc::clone(&inner);
                async move { Ok::<_, Infallible>(handle_request(inner, req).await) }
            });
            let mut builder = http1::Builder::new();
            builder
                .timer(TokioTimer::new())
                .header_read_timeout(Some(header_timeout));
            let _ = builder.serve_connection(io, service).await;
        });
        connections.push_back(handle);
    }
}
