use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Number, Value};

use crate::canonical::{canonical_decimal, canonical_json, sha256_hex};
use crate::config::{validate_slug, AllowConfig};
use crate::error::TraceError;
use crate::json::parse_strict;
use crate::redact::{is_allowed_attribute_key, is_safe_admitted_value, is_sensitive_attribute_key};

pub const SCHEMA: &str = "trace/1";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Log,
    Span,
    Metric,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Log => "log",
            Self::Span => "span",
            Self::Metric => "metric",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        match value {
            "log" => Some(Self::Log),
            "span" => Some(Self::Span),
            "metric" => Some(Self::Metric),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Actor {
    Operator,
    Agent,
    Harness,
    System,
}

impl Actor {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Operator => "operator",
            Self::Agent => "agent",
            Self::Harness => "harness",
            Self::System => "system",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        match value {
            "operator" => Some(Self::Operator),
            "agent" => Some(Self::Agent),
            "harness" => Some(Self::Harness),
            "system" => Some(Self::System),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Ok,
    Error,
    Cancelled,
    Unknown,
}

impl Outcome {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Error => "error",
            Self::Cancelled => "cancelled",
            Self::Unknown => "unknown",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        match value {
            "ok" => Some(Self::Ok),
            "error" => Some(Self::Error),
            "cancelled" => Some(Self::Cancelled),
            "unknown" => Some(Self::Unknown),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorType {
    Timeout,
    Auth,
    RateLimit,
    Tool,
    Parse,
    Internal,
    Unknown,
}

impl ErrorType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Timeout => "timeout",
            Self::Auth => "auth",
            Self::RateLimit => "rate_limit",
            Self::Tool => "tool",
            Self::Parse => "parse",
            Self::Internal => "internal",
            Self::Unknown => "unknown",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        match value {
            "timeout" => Some(Self::Timeout),
            "auth" => Some(Self::Auth),
            "rate_limit" => Some(Self::RateLimit),
            "tool" => Some(Self::Tool),
            "parse" => Some(Self::Parse),
            "internal" => Some(Self::Internal),
            "unknown" => Some(Self::Unknown),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Unknown,
    Ok,
    Error,
    Cancelled,
}

impl Status {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unknown => "unknown",
            Self::Ok => "ok",
            Self::Error => "error",
            Self::Cancelled => "cancelled",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        match value {
            "unknown" => Some(Self::Unknown),
            "ok" => Some(Self::Ok),
            "error" => Some(Self::Error),
            "cancelled" => Some(Self::Cancelled),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Instrument {
    Gauge,
    Sum,
}

impl Instrument {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Gauge => "gauge",
            Self::Sum => "sum",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        match value {
            "gauge" => Some(Self::Gauge),
            "sum" => Some(Self::Sum),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Temporality {
    Delta,
    Cumulative,
}

impl Temporality {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Delta => "delta",
            Self::Cumulative => "cumulative",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        match value {
            "delta" => Some(Self::Delta),
            "cumulative" => Some(Self::Cumulative),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unit {
    Ms,
    S,
    By,
    One,
    Token,
    Request,
}

impl Unit {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ms => "ms",
            Self::S => "s",
            Self::By => "By",
            Self::One => "1",
            Self::Token => "{token}",
            Self::Request => "{request}",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        match value {
            "ms" => Some(Self::Ms),
            "s" => Some(Self::S),
            "By" => Some(Self::By),
            "1" => Some(Self::One),
            "{token}" => Some(Self::Token),
            "{request}" => Some(Self::Request),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cost {
    pub amount: String,
    pub currency: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Event {
    pub project: String,
    pub repository: String,
    pub kind: Kind,
    pub event_time: u64,
    pub id: Option<String>,
    pub trace_id: Option<String>,
    pub span_id: Option<String>,
    pub parent_span_id: Option<String>,
    pub harness: Option<String>,
    pub actor: Option<Actor>,
    pub terminal: Option<String>,
    pub session_id: Option<String>,
    pub service: Option<String>,
    pub name: Option<String>,
    pub status: Option<Status>,
    pub duration_ms: Option<u64>,
    pub end_time: Option<u64>,
    pub tokens: Option<(u64, u64)>,
    pub cost: Option<Cost>,
    pub tool: Option<String>,
    pub outcome: Option<Outcome>,
    pub error_type: Option<ErrorType>,
    pub metric_name: Option<String>,
    pub instrument: Option<Instrument>,
    pub temporality: Option<Temporality>,
    pub unit: Option<Unit>,
    pub value: Option<String>,
    pub is_monotonic: Option<bool>,
    pub start_time_unix_nano: Option<u64>,
    pub flags: Option<u32>,
    pub attributes: BTreeMap<String, Value>,
    pub links: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IngestMode {
    Common,
    FromExport,
}

impl Event {
    pub fn ingress_value(&self) -> Result<Value, TraceError> {
        let mut map = Map::new();
        map.insert("schema".to_string(), Value::String(SCHEMA.to_string()));
        map.insert("project".to_string(), Value::String(self.project.clone()));
        map.insert(
            "repository".to_string(),
            Value::String(self.repository.clone()),
        );
        map.insert(
            "kind".to_string(),
            Value::String(self.kind.as_str().to_string()),
        );
        map.insert(
            "event_time".to_string(),
            Value::Number(self.event_time.into()),
        );
        if let Some(id) = &self.id {
            map.insert("id".to_string(), Value::String(id.clone()));
        }
        for (key, value) in [
            ("trace_id", &self.trace_id),
            ("span_id", &self.span_id),
            ("parent_span_id", &self.parent_span_id),
            ("harness", &self.harness),
            ("terminal", &self.terminal),
            ("session_id", &self.session_id),
            ("service", &self.service),
            ("name", &self.name),
            ("tool", &self.tool),
            ("metric_name", &self.metric_name),
            ("value", &self.value),
        ] {
            if let Some(value) = value {
                map.insert(key.to_string(), Value::String(value.clone()));
            }
        }
        if let Some(actor) = self.actor {
            map.insert(
                "actor".to_string(),
                Value::String(actor.as_str().to_string()),
            );
        }
        if let Some(status) = self.status {
            map.insert(
                "status".to_string(),
                Value::String(status.as_str().to_string()),
            );
        }
        if let Some(duration) = self.duration_ms {
            map.insert("duration_ms".to_string(), Value::Number(duration.into()));
        }
        if let Some(end_time) = self.end_time {
            map.insert("end_time".to_string(), Value::Number(end_time.into()));
        }
        if let Some((input, output)) = self.tokens {
            let mut tokens = Map::new();
            tokens.insert("input".to_string(), Value::Number(input.into()));
            tokens.insert("output".to_string(), Value::Number(output.into()));
            map.insert("tokens".to_string(), Value::Object(tokens));
        }
        if let Some(cost) = &self.cost {
            let mut cost_map = Map::new();
            cost_map.insert("amount".to_string(), Value::String(cost.amount.clone()));
            cost_map.insert("currency".to_string(), Value::String(cost.currency.clone()));
            map.insert("cost".to_string(), Value::Object(cost_map));
        }
        if let Some(outcome) = self.outcome {
            map.insert(
                "outcome".to_string(),
                Value::String(outcome.as_str().to_string()),
            );
        }
        if let Some(error_type) = self.error_type {
            map.insert(
                "error_type".to_string(),
                Value::String(error_type.as_str().to_string()),
            );
        }
        if let Some(instrument) = self.instrument {
            map.insert(
                "instrument".to_string(),
                Value::String(instrument.as_str().to_string()),
            );
        }
        if let Some(temporality) = self.temporality {
            map.insert(
                "temporality".to_string(),
                Value::String(temporality.as_str().to_string()),
            );
        }
        if let Some(unit) = self.unit {
            map.insert("unit".to_string(), Value::String(unit.as_str().to_string()));
        }
        if let Some(is_monotonic) = self.is_monotonic {
            map.insert("is_monotonic".to_string(), Value::Bool(is_monotonic));
        }
        if let Some(start_time) = self.start_time_unix_nano {
            map.insert(
                "start_time_unix_nano".to_string(),
                Value::Number(start_time.into()),
            );
        }
        if let Some(flags) = self.flags {
            map.insert("flags".to_string(), Value::Number(flags.into()));
        }
        if !self.attributes.is_empty() {
            let mut attrs = Map::new();
            for (key, value) in &self.attributes {
                attrs.insert(key.clone(), value.clone());
            }
            map.insert("attributes".to_string(), Value::Object(attrs));
        }
        if !self.links.is_empty() {
            map.insert(
                "links".to_string(),
                Value::Array(
                    self.links
                        .iter()
                        .map(|link| Value::String(link.clone()))
                        .collect(),
                ),
            );
        }
        Ok(Value::Object(map))
    }

    pub fn canonical_ingress_json(&self) -> Result<String, TraceError> {
        canonical_json(&self.ingress_value()?)
    }

    pub fn ingress_hash(&self) -> Result<String, TraceError> {
        Ok(sha256_hex(self.canonical_ingress_json()?.as_bytes()))
    }

    pub fn export_value(
        &self,
        store_id: &str,
        seq: u64,
        observed_at: u64,
    ) -> Result<Value, TraceError> {
        let mut map = match self.ingress_value()? {
            Value::Object(map) => map,
            _ => return Err(TraceError::InvalidField("event object")),
        };
        let mut store = Map::new();
        store.insert("store_id".to_string(), Value::String(store_id.to_string()));
        store.insert("seq".to_string(), Value::Number(seq.into()));
        store.insert("observed_at".to_string(), Value::Number(observed_at.into()));
        map.insert("store".to_string(), Value::Object(store));
        Ok(Value::Object(map))
    }

    pub fn validates_span_duration(&self) -> bool {
        self.kind != Kind::Span || self.duration_ms.is_some()
    }
}

fn parse_u64_number(value: &Value) -> Option<u64> {
    value.as_u64()
}

fn parse_u64_scalar(value: &Value) -> Option<u64> {
    match value {
        Value::Number(number) => number.as_u64(),
        Value::String(text) => {
            if text.is_empty() || !text.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            text.parse::<u64>().ok()
        }
        _ => None,
    }
}

fn parse_store_u64(value: &Value) -> Option<u64> {
    let value = parse_u64_number(value)?;
    (value <= i64::MAX as u64).then_some(value)
}

fn normalize_hex(value: &str, length: usize) -> Option<String> {
    if value.len() == length && value.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(value.to_ascii_lowercase())
    } else {
        None
    }
}

fn normalize_event_id(value: &str) -> Option<String> {
    if value.len() == 36 {
        let groups: Vec<&str> = value.split('-').collect();
        if groups.len() == 5
            && groups.iter().zip([8, 4, 4, 4, 12]).all(|(group, len)| {
                group.len() == len && group.bytes().all(|b| b.is_ascii_hexdigit())
            })
        {
            return Some(value.to_ascii_lowercase());
        }
    }
    if (1..=128).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Some(value.to_ascii_lowercase());
    }
    None
}

fn normalize_store_id(value: &str) -> Option<String> {
    if value.len() == 32 && value.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Some(value.to_ascii_lowercase());
    }
    normalize_event_id(value)
}

fn parse_currency(value: &str) -> Option<String> {
    if value.len() == 3 && value.bytes().all(|b| b.is_ascii_uppercase()) {
        Some(value.to_string())
    } else {
        None
    }
}

fn opt_string<'a>(
    obj: &'a Map<String, Value>,
    key: &'static str,
) -> Result<Option<&'a str>, TraceError> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text.as_str())),
        Some(_) => Err(TraceError::Rejected(key)),
    }
}

fn string_from_allowlist(
    obj: &Map<String, Value>,
    key: &'static str,
    config: &AllowConfig,
) -> Option<String> {
    let value = obj.get(key)?.as_str()?;
    if config.is_allowed_name(value) && is_safe_admitted_value(value) {
        Some(value.to_string())
    } else {
        None
    }
}

fn parse_required_slug(obj: &Map<String, Value>, key: &'static str) -> Result<String, TraceError> {
    let value = obj
        .get(key)
        .and_then(Value::as_str)
        .ok_or(TraceError::Rejected(key))?;
    validate_slug(value)?;
    Ok(value.to_string())
}

fn parse_tokens(obj: &Map<String, Value>) -> Result<Option<(u64, u64)>, TraceError> {
    let has_alias = obj.contains_key("input_tokens") || obj.contains_key("output_tokens");
    match obj.get("tokens") {
        Some(Value::Null) | None => {
            if !has_alias {
                return Ok(None);
            }
            let input = obj
                .get("input_tokens")
                .and_then(parse_u64_scalar)
                .ok_or(TraceError::Rejected("tokens"))?;
            let output = obj
                .get("output_tokens")
                .and_then(parse_u64_scalar)
                .ok_or(TraceError::Rejected("tokens"))?;
            if input > i64::MAX as u64 || output > i64::MAX as u64 {
                return Err(TraceError::Rejected("tokens range"));
            }
            Ok(Some((input, output)))
        }
        Some(Value::Object(map)) => {
            if has_alias {
                return Err(TraceError::Rejected("tokens duplicate shape"));
            }
            let input = map
                .get("input")
                .or_else(|| map.get("input_tokens"))
                .and_then(parse_u64_scalar)
                .ok_or(TraceError::Rejected("tokens"))?;
            let output = map
                .get("output")
                .or_else(|| map.get("output_tokens"))
                .and_then(parse_u64_scalar)
                .ok_or(TraceError::Rejected("tokens"))?;
            if input > i64::MAX as u64 || output > i64::MAX as u64 {
                return Err(TraceError::Rejected("tokens range"));
            }
            Ok(Some((input, output)))
        }
        Some(_) => Err(TraceError::Rejected("tokens")),
    }
}

fn parse_cost(obj: &Map<String, Value>) -> Result<Option<Cost>, TraceError> {
    let top_currency = obj.get("currency").and_then(Value::as_str);
    match obj.get("cost") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Object(map)) => {
            let amount_value = map
                .get("amount")
                .or_else(|| map.get("value"))
                .ok_or(TraceError::Rejected("cost.amount"))?;
            let amount = match amount_value {
                Value::String(text) => canonical_decimal(text)?,
                Value::Number(number) if number.as_u64().is_some() => {
                    canonical_decimal(&number.as_u64().unwrap().to_string())?
                }
                _ => return Err(TraceError::Rejected("cost.amount")),
            };
            let currency = map
                .get("currency")
                .and_then(Value::as_str)
                .and_then(parse_currency)
                .ok_or(TraceError::Rejected("cost.currency"))?;
            Ok(Some(Cost { amount, currency }))
        }
        Some(Value::String(text)) => {
            let currency = top_currency
                .and_then(parse_currency)
                .ok_or(TraceError::Rejected("cost.currency"))?;
            let amount = canonical_decimal(text)?;
            Ok(Some(Cost { amount, currency }))
        }
        Some(_) => Err(TraceError::Rejected("cost")),
    }
}

fn parse_metric_value(value: &Value) -> Result<String, TraceError> {
    match value {
        Value::String(text) => canonical_decimal(text),
        Value::Number(number) => {
            if let Some(unsigned) = number.as_u64() {
                canonical_decimal(&unsigned.to_string())
            } else if let Some(signed) = number.as_i64() {
                if signed < 0 {
                    Err(TraceError::Rejected("metric value negative"))
                } else {
                    canonical_decimal(&signed.to_string())
                }
            } else {
                Err(TraceError::Rejected(
                    "metric value must be integer or decimal string",
                ))
            }
        }
        _ => Err(TraceError::Rejected("metric value")),
    }
}

fn parse_attributes(
    obj: &Map<String, Value>,
    event_project: &str,
    event_repository: &str,
    config: &AllowConfig,
) -> Result<BTreeMap<String, Value>, TraceError> {
    let mut attributes = BTreeMap::new();
    let Some(Value::Object(input)) = obj.get("attributes") else {
        // Missing, null, or non-object attributes are dropped.
        return Ok(attributes);
    };
    for (key, value) in input {
        if is_sensitive_attribute_key(key) || !is_allowed_attribute_key(key) {
            continue;
        }
        let Some(normalized) =
            normalize_attribute_value(key, value, event_project, event_repository, config)
        else {
            continue;
        };
        attributes.insert(key.clone(), normalized);
    }
    Ok(attributes)
}

fn normalize_attribute_value(
    key: &str,
    value: &Value,
    event_project: &str,
    event_repository: &str,
    config: &AllowConfig,
) -> Option<Value> {
    if matches!(value, Value::Null | Value::Object(_) | Value::Array(_)) {
        return None;
    }
    match key {
        "gen_ai.usage.input_tokens"
        | "gen_ai.usage.output_tokens"
        | "gen_ai.usage.total_tokens"
        | "gen_ai.duration.ms" => {
            let number = parse_u64_scalar(value)?;
            if number > i64::MAX as u64 {
                return None;
            }
            Some(Value::Number(Number::from(number)))
        }
        "gen_ai.usage.cost" => match value {
            Value::String(text) => canonical_decimal(text).ok().map(Value::String),
            Value::Number(number) if number.as_u64().is_some() => {
                canonical_decimal(&number.as_u64().unwrap().to_string())
                    .ok()
                    .map(Value::String)
            }
            _ => None,
        },
        "http.response.status_code" => {
            let number = parse_u64_scalar(value)?;
            ((100..=599).contains(&number)).then(|| Value::Number(Number::from(number)))
        }
        "http.request.method" => {
            let text = value.as_str()?;
            [
                "GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "CONNECT", "TRACE",
            ]
            .contains(&text)
            .then(|| Value::String(text.to_string()))
        }
        "gen_ai.error.type" | "error.type" => {
            let text = value.as_str()?;
            let parsed = ErrorType::parse(text)?;
            Some(Value::String(parsed.as_str().to_string()))
        }
        "tool.outcome" => {
            let text = value.as_str()?;
            let parsed = Outcome::parse(text)?;
            Some(Value::String(parsed.as_str().to_string()))
        }
        "tracepatrol.project" => {
            let text = value.as_str()?;
            if validate_slug(text).is_ok() && text == event_project {
                Some(Value::String(text.to_string()))
            } else {
                None
            }
        }
        "tracepatrol.repository" => {
            let text = value.as_str()?;
            if validate_slug(text).is_ok() && text == event_repository {
                Some(Value::String(text.to_string()))
            } else {
                None
            }
        }
        "tracepatrol.terminal" => {
            let text = value.as_str()?;
            (config.is_allowed_terminal(text) && is_safe_admitted_value(text))
                .then(|| Value::String(text.to_string()))
        }
        "tracepatrol.session_id" => {
            let text = value.as_str()?;
            (config.is_allowed_session(text) && is_safe_admitted_value(text))
                .then(|| Value::String(text.to_string()))
        }
        "tracepatrol.card"
        | "tracepatrol.issue"
        | "tracepatrol.pr"
        | "tracepatrol.step"
        | "tracepatrol.run_id"
        | "tracepatrol.token.type" => {
            let normalized = crate::correlation::normalize_json_attr_context(key, value)?;
            Some(crate::correlation::context_to_json(&normalized))
        }
        crate::profile::KEY_PROFILE
        | crate::profile::KEY_VISIBILITY
        | crate::profile::KEY_CARD_REF
        | crate::profile::KEY_STAGE => crate::profile::normalize_exclusive_attr(key, value),
        _ => {
            let text = value.as_str()?;
            (config.is_allowed_name(text) && is_safe_admitted_value(text))
                .then(|| Value::String(text.to_string()))
        }
    }
}

fn parse_links(obj: &Map<String, Value>) -> Result<Vec<String>, TraceError> {
    let Some(value) = obj.get("links") else {
        return Ok(Vec::new());
    };
    if matches!(value, Value::Null) {
        return Ok(Vec::new());
    }
    let Value::Array(items) = value else {
        return Err(TraceError::Rejected("links"));
    };
    let mut links = BTreeSet::new();
    for item in items {
        match item {
            Value::String(text) => {
                let id = normalize_hex(text, 32)
                    .or_else(|| normalize_hex(text, 16))
                    .ok_or(TraceError::Rejected("links"))?;
                links.insert(id);
            }
            Value::Object(map) => {
                if map.keys().any(|key| key != "trace_id" && key != "span_id") {
                    return Err(TraceError::Rejected("links"));
                }
                let trace = map
                    .get("trace_id")
                    .and_then(Value::as_str)
                    .and_then(|text| normalize_hex(text, 32))
                    .ok_or(TraceError::Rejected("links"))?;
                let normalized = match map.get("span_id") {
                    Some(Value::Null) | None => trace,
                    Some(Value::String(span)) => {
                        let span = normalize_hex(span, 16).ok_or(TraceError::Rejected("links"))?;
                        format!("{trace}:{span}")
                    }
                    _ => return Err(TraceError::Rejected("links")),
                };
                links.insert(normalized);
            }
            _ => return Err(TraceError::Rejected("links")),
        }
    }
    Ok(links.into_iter().collect())
}

fn validate_export_store(value: &Value) -> Result<(), TraceError> {
    let Value::Object(map) = value else {
        return Err(TraceError::Rejected("export store object"));
    };
    if map.len() != 3
        || !map.contains_key("store_id")
        || !map.contains_key("seq")
        || !map.contains_key("observed_at")
    {
        return Err(TraceError::Rejected("export store schema"));
    }
    let store_id = map
        .get("store_id")
        .and_then(Value::as_str)
        .and_then(normalize_store_id)
        .ok_or(TraceError::Rejected("export store_id"))?;
    let _ = store_id;
    let seq = map
        .get("seq")
        .and_then(parse_u64_number)
        .filter(|seq| *seq >= 1 && *seq <= i64::MAX as u64)
        .ok_or(TraceError::Rejected("export seq"))?;
    let _ = seq;
    let _observed = map
        .get("observed_at")
        .and_then(parse_store_u64)
        .ok_or(TraceError::Rejected("export observed_at"))?;
    Ok(())
}

pub fn normalize_json_line(
    input: &[u8],
    config: &AllowConfig,
    mode: IngestMode,
    cli_pair: Option<(&str, &str)>,
) -> Result<Event, TraceError> {
    let value = parse_strict(input)?;
    normalize_value(value, config, mode, cli_pair)
}

pub fn normalize_value(
    value: Value,
    config: &AllowConfig,
    mode: IngestMode,
    cli_pair: Option<(&str, &str)>,
) -> Result<Event, TraceError> {
    let Value::Object(obj) = value else {
        return Err(TraceError::Rejected("event must be an object"));
    };
    if obj
        .keys()
        .any(|key| matches!(key.as_str(), "seq" | "observed_at" | "store_id"))
    {
        return Err(TraceError::Rejected("writer fields are not allowed"));
    }
    match mode {
        IngestMode::Common => {
            if obj.contains_key("store") {
                return Err(TraceError::Rejected(
                    "store envelope requires --from-export",
                ));
            }
        }
        IngestMode::FromExport => {
            let store = obj
                .get("store")
                .ok_or(TraceError::Rejected("export store object required"))?;
            validate_export_store(store)?;
        }
    }
    let schema = obj
        .get("schema")
        .and_then(Value::as_str)
        .ok_or(TraceError::Rejected("schema"))?;
    if schema != SCHEMA {
        return Err(TraceError::Rejected("schema"));
    }
    let project = parse_required_slug(&obj, "project")?;
    let repository = parse_required_slug(&obj, "repository")?;
    match mode {
        IngestMode::Common => {
            let (flag_project, flag_repository) = cli_pair.ok_or(TraceError::Rejected(
                "project and repository flags are required",
            ))?;
            if flag_project != project || flag_repository != repository {
                return Err(TraceError::Rejected(
                    "project/repository flags must match event",
                ));
            }
        }
        IngestMode::FromExport => {
            if let Some((flag_project, flag_repository)) = cli_pair {
                if flag_project != project || flag_repository != repository {
                    return Err(TraceError::Rejected(
                        "project/repository flags must match event",
                    ));
                }
            }
        }
    }
    config.require_pair(&project, &repository)?;
    // R6.3.1: any Patrol-exclusive key switches the event to the closed `patrol.v1` profile;
    // a violation is a typed profile rejection and never falls back to the generic path.
    let profile_attr_count = if crate::profile::is_profile_event(&obj) {
        crate::profile::check_raw(&obj, mode == IngestMode::FromExport, false)
            .map_err(TraceError::Profile)?;
        match obj.get("attributes") {
            Some(Value::Object(attrs)) => Some(attrs.len()),
            _ => {
                return Err(TraceError::Profile(
                    crate::profile::ProfileReason::ShapeInvalid,
                ))
            }
        }
    } else {
        None
    };
    let kind_text = obj
        .get("kind")
        .and_then(Value::as_str)
        .ok_or(TraceError::Rejected("kind"))?;
    let kind = Kind::parse(kind_text).ok_or(TraceError::Rejected("kind"))?;
    let event_time = obj
        .get("event_time")
        .and_then(parse_store_u64)
        .ok_or(TraceError::Rejected("event_time"))?;
    let id = match obj.get("id") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => {
            Some(normalize_event_id(text).ok_or(TraceError::Rejected("id"))?)
        }
        Some(_) => return Err(TraceError::Rejected("id")),
    };
    let trace_id = match obj.get("trace_id") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => {
            Some(normalize_hex(text, 32).ok_or(TraceError::Rejected("trace_id"))?)
        }
        Some(_) => return Err(TraceError::Rejected("trace_id")),
    };
    let span_id = match obj.get("span_id") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => {
            Some(normalize_hex(text, 16).ok_or(TraceError::Rejected("span_id"))?)
        }
        Some(_) => return Err(TraceError::Rejected("span_id")),
    };
    let parent_span_id = match obj.get("parent_span_id") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => {
            Some(normalize_hex(text, 16).ok_or(TraceError::Rejected("parent_span_id"))?)
        }
        Some(_) => return Err(TraceError::Rejected("parent_span_id")),
    };
    let harness = match obj.get("harness") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => {
            let allowed = [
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
            Some(if allowed.contains(&text.as_str()) {
                text.clone()
            } else {
                "other".to_string()
            })
        }
        Some(_) => return Err(TraceError::Rejected("harness")),
    };
    let actor = match opt_string(&obj, "actor")? {
        None => None,
        Some(text) => Some(Actor::parse(text).ok_or(TraceError::Rejected("actor"))?),
    };
    let outcome = match opt_string(&obj, "outcome")? {
        None => None,
        Some(text) => Some(Outcome::parse(text).ok_or(TraceError::Rejected("outcome"))?),
    };
    let error_type = match opt_string(&obj, "error_type")? {
        None => None,
        Some(text) => Some(ErrorType::parse(text).ok_or(TraceError::Rejected("error_type"))?),
    };
    let status = match opt_string(&obj, "status")? {
        None | Some("unset") => None,
        Some(text) => Some(Status::parse(text).ok_or(TraceError::Rejected("status"))?),
    };
    let terminal = match obj.get("terminal").and_then(Value::as_str) {
        Some(text) if config.is_allowed_terminal(text) && is_safe_admitted_value(text) => {
            Some(text.to_string())
        }
        _ => None,
    };
    let session_id = match obj.get("session_id").and_then(Value::as_str) {
        Some(text) if config.is_allowed_session(text) && is_safe_admitted_value(text) => {
            Some(text.to_string())
        }
        _ => None,
    };
    let service = string_from_allowlist(&obj, "service", config);
    let name = string_from_allowlist(&obj, "name", config);
    let tool = string_from_allowlist(&obj, "tool", config);
    let duration_ms = match obj.get("duration_ms") {
        None | Some(Value::Null) => None,
        Some(value) => Some(
            value
                .as_u64()
                .filter(|duration| *duration <= i64::MAX as u64)
                .ok_or(TraceError::Rejected("duration_ms"))?,
        ),
    };
    if kind == Kind::Span {
        if trace_id.is_none() || span_id.is_none() {
            return Err(TraceError::Rejected("span requires trace_id/span_id"));
        }
        if duration_ms.is_none() {
            return Err(TraceError::Rejected("span requires duration_ms"));
        }
    }
    let end_time = match duration_ms {
        Some(duration) => {
            let end = event_time
                .checked_add(duration)
                .filter(|end| *end <= i64::MAX as u64)
                .ok_or(TraceError::Rejected("end_time range"))?;
            if let Some(provided) = obj.get("end_time") {
                if matches!(provided, Value::Null) {
                    // treated as absent
                } else {
                    let provided =
                        parse_store_u64(provided).ok_or(TraceError::Rejected("end_time"))?;
                    if provided != end {
                        return Err(TraceError::Rejected("end_time mismatch"));
                    }
                }
            }
            Some(end)
        }
        None => {
            if obj
                .get("end_time")
                .is_some_and(|value| !matches!(value, Value::Null))
            {
                return Err(TraceError::Rejected("end_time without duration"));
            }
            None
        }
    };
    let tokens = parse_tokens(&obj)?;
    let cost = parse_cost(&obj)?;
    let attributes = parse_attributes(&obj, &project, &repository, config)?;
    let links = parse_links(&obj)?;

    let mut metric_name = None;
    let mut instrument = None;
    let mut temporality = None;
    let mut unit = None;
    let mut value = None;
    let mut is_monotonic = None;
    let mut start_time_unix_nano = None;
    let mut flags = None;
    if kind == Kind::Metric {
        let name_text = obj
            .get("metric_name")
            .and_then(Value::as_str)
            .ok_or(TraceError::Rejected("metric_name required"))?;
        if !config.is_allowed_name(name_text) || !is_safe_admitted_value(name_text) {
            if profile_attr_count.is_some() {
                // Profile metric not configured in the exact `allowed_names`: still a permanent
                // point rejection, counted as `metric_invalid`.
                return Err(TraceError::Profile(
                    crate::profile::ProfileReason::MetricInvalid,
                ));
            }
            return Err(TraceError::Rejected("metric_name not allowed"));
        }
        metric_name = Some(name_text.to_string());
        let instrument_text = obj
            .get("instrument")
            .and_then(Value::as_str)
            .ok_or(TraceError::Rejected("instrument"))?;
        let parsed_instrument =
            Instrument::parse(instrument_text).ok_or(TraceError::Rejected("instrument"))?;
        instrument = Some(parsed_instrument);
        match parsed_instrument {
            Instrument::Sum => {
                let text = obj
                    .get("temporality")
                    .and_then(Value::as_str)
                    .ok_or(TraceError::Rejected("sum temporality required"))?;
                temporality =
                    Some(Temporality::parse(text).ok_or(TraceError::Rejected("temporality"))?);
                let monotonic = obj
                    .get("is_monotonic")
                    .and_then(Value::as_bool)
                    .ok_or(TraceError::Rejected("sum is_monotonic required"))?;
                is_monotonic = Some(monotonic);
            }
            Instrument::Gauge => {
                if obj
                    .get("temporality")
                    .is_some_and(|v| !matches!(v, Value::Null))
                {
                    return Err(TraceError::Rejected("gauge temporality prohibited"));
                }
                if obj
                    .get("is_monotonic")
                    .is_some_and(|v| !matches!(v, Value::Null))
                {
                    return Err(TraceError::Rejected("gauge is_monotonic prohibited"));
                }
            }
        }
        if let Some(Value::String(text)) = obj.get("unit") {
            unit = Unit::parse(text);
        }
        let value_input = obj
            .get("value")
            .ok_or(TraceError::Rejected("metric value required"))?;
        value = Some(parse_metric_value(value_input)?);
        start_time_unix_nano = match obj.get("start_time_unix_nano") {
            None | Some(Value::Null) => None,
            Some(raw) => {
                let start =
                    parse_store_u64(raw).ok_or(TraceError::Rejected("start_time_unix_nano"))?;
                if start == 0 {
                    None
                } else {
                    if start > event_time {
                        return Err(TraceError::Rejected(
                            "start_time_unix_nano after event_time",
                        ));
                    }
                    Some(start)
                }
            }
        };
        let flag_value = match obj.get("flags") {
            None | Some(Value::Null) => 0u32,
            Some(raw) => raw
                .as_u64()
                .filter(|value| *value <= u32::MAX as u64)
                .ok_or(TraceError::Rejected("flags"))? as u32,
        };
        flags = Some(flag_value);
    } else {
        for key in [
            "metric_name",
            "instrument",
            "temporality",
            "value",
            "is_monotonic",
            "start_time_unix_nano",
            "flags",
        ] {
            if obj.get(key).is_some_and(|v| !matches!(v, Value::Null)) {
                return Err(TraceError::Rejected("metric field on non-metric event"));
            }
        }
    }
    let event = Event {
        project,
        repository,
        kind,
        event_time,
        id,
        trace_id,
        span_id,
        parent_span_id,
        harness,
        actor,
        terminal,
        session_id,
        service,
        name,
        status,
        duration_ms,
        end_time,
        tokens,
        cost,
        tool,
        outcome,
        error_type,
        metric_name,
        instrument,
        temporality,
        unit,
        value,
        is_monotonic,
        start_time_unix_nano,
        flags,
        attributes,
        links,
    };
    if let Some(raw_attr_count) = profile_attr_count {
        crate::profile::check_normalized(&event, raw_attr_count).map_err(TraceError::Profile)?;
    }
    // Validate canonicalization and hash can be produced before any persistence.
    let _ = event.canonical_ingress_json()?;
    Ok(event)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg() -> AllowConfig {
        let mut cfg = AllowConfig::default();
        cfg.add_pair("patrolworks:tracepatrol").unwrap();
        cfg.allowed_names
            .insert("gen_ai.client.token.usage".to_string());
        cfg.allowed_names.insert("safe-name".to_string());
        cfg.allowed_names.insert("safe-tool".to_string());
        cfg.allowed_sessions.insert("session-public".to_string());
        cfg.allowed_terminals.insert("terminal-public".to_string());
        cfg
    }

    fn base(kind: &str) -> Value {
        serde_json::json!({
            "schema": "trace/1",
            "project": "patrolworks",
            "repository": "tracepatrol",
            "kind": kind,
            "event_time": 1000,
        })
    }

    #[test]
    fn metric_requires_allowed_name_and_sum_columns_hash() {
        let mut value = base("metric");
        value["metric_name"] = Value::String("gen_ai.client.token.usage".into());
        value["instrument"] = Value::String("sum".into());
        value["temporality"] = Value::String("delta".into());
        value["is_monotonic"] = Value::Bool(true);
        value["value"] = Value::String("1.00".into());
        let cfg = cfg();
        let event = normalize_value(
            value,
            &cfg,
            IngestMode::Common,
            Some(("patrolworks", "tracepatrol")),
        )
        .unwrap();
        assert_eq!(event.value.as_deref(), Some("1"));
        assert_eq!(event.flags, Some(0));
        assert!(event.ingress_hash().is_ok());

        let mut bad = base("metric");
        bad["metric_name"] = Value::String("canary-metric".into());
        bad["instrument"] = Value::String("gauge".into());
        bad["value"] = Value::Number(1.into());
        assert!(matches!(
            normalize_value(
                bad,
                &cfg,
                IngestMode::Common,
                Some(("patrolworks", "tracepatrol"))
            ),
            Err(TraceError::Rejected(_))
        ));
    }

    #[test]
    fn span_requires_duration_and_zero_is_valid() {
        let mut span = base("span");
        span["trace_id"] = Value::String("a".repeat(32));
        span["span_id"] = Value::String("b".repeat(16));
        let cfg = cfg();
        assert!(normalize_value(
            span.clone(),
            &cfg,
            IngestMode::Common,
            Some(("patrolworks", "tracepatrol"))
        )
        .is_err());
        span["duration_ms"] = Value::Number(0.into());
        let event = normalize_value(
            span,
            &cfg,
            IngestMode::Common,
            Some(("patrolworks", "tracepatrol")),
        )
        .unwrap();
        assert_eq!(event.duration_ms, Some(0));
        assert_eq!(event.end_time, Some(1000));
    }

    #[test]
    fn sensitive_and_unknown_content_dropped() {
        let mut log = base("log");
        log["token"] = Value::String("canary-unknown".into());
        log["prompt"] = Value::String("canary-prompt".into());
        log["attributes"] = serde_json::json!({
            "token": "canary-sensitive",
            "tokens": "canary-tokens",
            "unknown": "canary-unknown-attr",
            "tool.name": "safe-tool",
            "http.request.method": "GET",
        });
        let cfg = cfg();
        let event = normalize_value(
            log,
            &cfg,
            IngestMode::Common,
            Some(("patrolworks", "tracepatrol")),
        )
        .unwrap();
        let json = event.canonical_ingress_json().unwrap();
        assert!(!json.contains("canary"));
        assert!(event.attributes.contains_key("tool.name"));
        assert!(event.attributes.contains_key("http.request.method"));
    }

    #[test]
    fn writer_fields_rejected_common() {
        let mut log = base("log");
        log["seq"] = Value::Number(1.into());
        let cfg = cfg();
        assert!(normalize_value(
            log,
            &cfg,
            IngestMode::Common,
            Some(("patrolworks", "tracepatrol"))
        )
        .is_err());
    }
}
