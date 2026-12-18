//! Wire-independent OTLP model shared by JSON and protobuf decoders, plus normalization into
//! the existing trace/1 pipeline (redaction, canonical hash and store are reused unchanged).

use std::collections::BTreeMap;

use serde_json::{Map, Number, Value};

use crate::canonical::canonical_f64_decimal;
use crate::config::AllowConfig;
use crate::correlation::{
    is_context_key, map_claude_token_type, map_harness, resolve_layers, valid_actor, valid_run_id,
    valid_step, valid_token_type, ContextValue,
};
use crate::error::TraceError;
use crate::profile::{self, ProfileReason};
use crate::trace1::{normalize_value, Event, IngestMode};

#[derive(Clone, Debug)]
pub enum AttrValue {
    Str(String),
    Bool(bool),
    Int(i64),
    Double(f64),
    Drop,
}

#[derive(Clone, Debug)]
pub struct Attr {
    pub key: String,
    pub value: AttrValue,
}

#[derive(Clone, Debug, Default)]
pub struct Resource {
    pub attributes: Vec<Attr>,
}

#[derive(Clone, Debug)]
pub enum PermanentReject {
    Record,
}

#[derive(Clone, Debug)]
pub struct LogRecord {
    pub time_unix_nano: u64,
    pub observed_time_unix_nano: u64,
    pub severity_number: i32,
    pub event_name: String,
    pub attributes: Vec<Attr>,
    pub trace_id: Option<Vec<u8>>,
    pub span_id: Option<Vec<u8>>,
}

#[derive(Clone, Debug, Default)]
pub struct LogsScope {
    /// R6.3.1: the instrumentation scope carries a Patrol-exclusive attribute key; every record
    /// under it is rejected (scope attributes are otherwise not propagated to records).
    pub profile_key: bool,
    pub records: Vec<Result<LogRecord, PermanentReject>>,
}

#[derive(Clone, Debug)]
pub struct LogsResource {
    pub resource: Option<Resource>,
    pub scopes: Vec<LogsScope>,
}

#[derive(Clone, Debug, Default)]
pub struct LogsRequest {
    pub resources: Vec<LogsResource>,
}

#[derive(Clone, Debug)]
pub struct SpanLink {
    pub trace_id: Option<Vec<u8>>,
    pub span_id: Option<Vec<u8>>,
}

#[derive(Clone, Debug)]
pub struct SpanRecord {
    pub trace_id: Option<Vec<u8>>,
    pub span_id: Option<Vec<u8>>,
    pub parent_span_id: Option<Vec<u8>>,
    pub name: String,
    pub start_time_unix_nano: u64,
    pub end_time_unix_nano: u64,
    pub status_code: i32,
    pub attributes: Vec<Attr>,
    pub links: Vec<SpanLink>,
}

#[derive(Clone, Debug, Default)]
pub struct TracesScope {
    /// R6.3.1: the instrumentation scope carries a Patrol-exclusive attribute key; every record
    /// under it is rejected (scope attributes are otherwise not propagated to records).
    pub profile_key: bool,
    pub spans: Vec<Result<SpanRecord, PermanentReject>>,
}

#[derive(Clone, Debug)]
pub struct TracesResource {
    pub resource: Option<Resource>,
    pub scopes: Vec<TracesScope>,
}

#[derive(Clone, Debug, Default)]
pub struct TracesRequest {
    pub resources: Vec<TracesResource>,
}

#[derive(Clone, Debug)]
pub enum PointValue {
    Int(i64),
    Double(f64),
}

#[derive(Clone, Debug)]
pub struct NumberPoint {
    pub attributes: Vec<Attr>,
    pub start_time_unix_nano: u64,
    pub time_unix_nano: u64,
    pub flags: u32,
    pub value: PointValue,
}

#[derive(Clone, Debug)]
pub enum MetricData {
    Gauge {
        points: Vec<Result<NumberPoint, PermanentReject>>,
    },
    Sum {
        points: Vec<Result<NumberPoint, PermanentReject>>,
        temporality: i32,
        is_monotonic: bool,
    },
    Unsupported {
        point_count: usize,
    },
}

#[derive(Clone, Debug)]
pub struct Metric {
    pub name: String,
    pub unit: String,
    pub data: MetricData,
}

#[derive(Clone, Debug, Default)]
pub struct MetricsScope {
    /// R6.3.1: the instrumentation scope carries a Patrol-exclusive attribute key; every record
    /// under it is rejected (scope attributes are otherwise not propagated to records).
    pub profile_key: bool,
    pub metrics: Vec<Metric>,
}

#[derive(Clone, Debug)]
pub struct MetricsResource {
    pub resource: Option<Resource>,
    pub scopes: Vec<MetricsScope>,
}

#[derive(Clone, Debug, Default)]
pub struct MetricsRequest {
    pub resources: Vec<MetricsResource>,
}

#[derive(Clone, Debug)]
pub enum SignalRequest {
    Logs(LogsRequest),
    Traces(TracesRequest),
    Metrics(MetricsRequest),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Signal {
    Logs,
    Traces,
    Metrics,
}

#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub max_header_bytes: usize,
    pub max_wire_bytes: usize,
    pub max_uncompressed_bytes: usize,
    pub max_active: usize,
    pub max_queued: usize,
    pub max_connections: usize,
    pub global_budget_bytes: usize,
    pub deadline_ms: u64,
    pub max_records: usize,
    pub max_attrs: usize,
    pub max_string_bytes: usize,
    pub max_depth: usize,
    pub max_response_bytes: usize,
}

pub const DEFAULT_LIMITS: Limits = Limits {
    max_header_bytes: 16 * 1024,
    max_wire_bytes: 4 * 1024 * 1024,
    max_uncompressed_bytes: 16 * 1024 * 1024,
    max_active: 8,
    max_queued: 32,
    max_connections: 64,
    global_budget_bytes: 32 * 1024 * 1024,
    deadline_ms: 10_000,
    max_records: 2048,
    max_attrs: 128,
    max_string_bytes: 4096,
    max_depth: 8,
    max_response_bytes: 1024 * 1024,
};

#[derive(Clone, Debug)]
pub struct NormalizedBatch {
    pub events: Vec<Event>,
    pub rejected: u64,
    pub had_records: bool,
    /// R6.3.1 profile rejections (one fixed reason per rejected record; included in `rejected`).
    pub profile_rejects: Vec<ProfileReason>,
}

#[derive(Clone, Debug)]
pub struct NormalizeError;

impl Limits {
    pub fn validate_lowered(&self) -> Result<(), TraceError> {
        let checks = [
            (self.max_header_bytes, DEFAULT_LIMITS.max_header_bytes),
            (self.max_wire_bytes, DEFAULT_LIMITS.max_wire_bytes),
            (
                self.max_uncompressed_bytes,
                DEFAULT_LIMITS.max_uncompressed_bytes,
            ),
            (self.max_active, DEFAULT_LIMITS.max_active),
            (self.max_queued, DEFAULT_LIMITS.max_queued),
            (self.max_connections, DEFAULT_LIMITS.max_connections),
            (self.global_budget_bytes, DEFAULT_LIMITS.global_budget_bytes),
            (self.max_records, DEFAULT_LIMITS.max_records),
            (self.max_attrs, DEFAULT_LIMITS.max_attrs),
            (self.max_string_bytes, DEFAULT_LIMITS.max_string_bytes),
            (self.max_depth, DEFAULT_LIMITS.max_depth),
            (self.max_response_bytes, DEFAULT_LIMITS.max_response_bytes),
        ];
        if checks
            .iter()
            .any(|(value, hard)| *value == 0 || *value > *hard)
            || self.deadline_ms == 0
            || self.deadline_ms > DEFAULT_LIMITS.deadline_ms
        {
            return Err(TraceError::InvalidConfig(
                "server limits must be positive and not exceed hard defaults",
            ));
        }
        Ok(())
    }
}

pub fn check_string(value: &str, limits: &Limits) -> Result<(), NormalizeError> {
    if value.len() > limits.max_string_bytes {
        Err(NormalizeError)
    } else {
        Ok(())
    }
}

pub fn check_attrs(attrs: &[Attr], limits: &Limits) -> Result<(), NormalizeError> {
    if attrs.len() > limits.max_attrs {
        return Err(NormalizeError);
    }
    for attr in attrs {
        check_string(&attr.key, limits)?;
        if let AttrValue::Str(text) = &attr.value {
            check_string(text, limits)?;
        }
    }
    Ok(())
}

pub fn validate_request_limits(
    request: &SignalRequest,
    limits: &Limits,
) -> Result<(), NormalizeError> {
    let mut records = 0usize;
    match request {
        SignalRequest::Logs(logs) => {
            for resource in &logs.resources {
                if let Some(res) = &resource.resource {
                    check_attrs(&res.attributes, limits)?;
                }
                for scope in &resource.scopes {
                    for record in &scope.records {
                        records += 1;
                        if let Ok(record) = record {
                            check_string(&record.event_name, limits)?;
                            check_attrs(&record.attributes, limits)?;
                        }
                    }
                }
            }
        }
        SignalRequest::Traces(traces) => {
            for resource in &traces.resources {
                if let Some(res) = &resource.resource {
                    check_attrs(&res.attributes, limits)?;
                }
                for scope in &resource.scopes {
                    for span in &scope.spans {
                        records += 1;
                        if let Ok(span) = span {
                            check_string(&span.name, limits)?;
                            check_attrs(&span.attributes, limits)?;
                        }
                    }
                }
            }
        }
        SignalRequest::Metrics(metrics) => {
            for resource in &metrics.resources {
                if let Some(res) = &resource.resource {
                    check_attrs(&res.attributes, limits)?;
                }
                for scope in &resource.scopes {
                    for metric in &scope.metrics {
                        check_string(&metric.name, limits)?;
                        check_string(&metric.unit, limits)?;
                        match &metric.data {
                            MetricData::Gauge { points } | MetricData::Sum { points, .. } => {
                                records += points.len();
                                for point in points.iter().flatten() {
                                    check_attrs(&point.attributes, limits)?;
                                }
                            }
                            MetricData::Unsupported { point_count } => {
                                records += point_count;
                            }
                        }
                    }
                }
            }
        }
    }
    if records > limits.max_records {
        return Err(NormalizeError);
    }
    Ok(())
}

pub type ContextLayer = BTreeMap<String, Option<ContextValue>>;

fn otlp_attr_context(key: &str, value: &AttrValue) -> Option<ContextValue> {
    match key {
        "tracepatrol.card" | "tracepatrol.issue" | "tracepatrol.pr" => {
            let AttrValue::Int(number) = value else {
                return None;
            };
            (*number >= 1).then_some(ContextValue::Number(*number as u64))
        }
        "tracepatrol.step" => match value {
            AttrValue::Str(text) if valid_step(text) => Some(ContextValue::Text(text.clone())),
            _ => None,
        },
        "tracepatrol.run_id" => match value {
            AttrValue::Str(text) if valid_run_id(text) => Some(ContextValue::Text(text.clone())),
            _ => None,
        },
        "tracepatrol.token.type" => match value {
            AttrValue::Str(text) if valid_token_type(text) => {
                Some(ContextValue::Text(text.clone()))
            }
            _ => None,
        },
        "tracepatrol.harness" => match value {
            AttrValue::Str(text) => {
                map_harness(text).map(|mapped| ContextValue::Text(mapped.to_string()))
            }
            _ => None,
        },
        "tracepatrol.actor" => match value {
            AttrValue::Str(text) if valid_actor(text) => Some(ContextValue::Text(text.clone())),
            _ => None,
        },
        _ => None,
    }
}

pub fn otlp_context_from_attrs(attrs: &[Attr]) -> ContextLayer {
    let mut layer = ContextLayer::new();
    for attr in attrs {
        if is_context_key(&attr.key) {
            layer.insert(attr.key.clone(), otlp_attr_context(&attr.key, &attr.value));
        }
    }
    layer
}

/// Minimal Claude native mapping on record/point attributes: model -> gen_ai.request.model,
/// type -> tracepatrol.token.type for known token types; unknown native token types drop.
fn canonicalize_native_attrs(attrs: &[Attr]) -> Vec<Attr> {
    let has_model = attrs.iter().any(|attr| attr.key == "gen_ai.request.model");
    let has_token_type = attrs
        .iter()
        .any(|attr| attr.key == "tracepatrol.token.type");
    let mut out = attrs.to_vec();
    for attr in attrs {
        if attr.key == "model" && !has_model {
            if let AttrValue::Str(text) = &attr.value {
                out.push(Attr {
                    key: "gen_ai.request.model".to_string(),
                    value: AttrValue::Str(text.clone()),
                });
            }
        } else if attr.key == "type" && !has_token_type {
            if let AttrValue::Str(text) = &attr.value {
                if let Some(mapped) = map_claude_token_type(text) {
                    out.push(Attr {
                        key: "tracepatrol.token.type".to_string(),
                        value: AttrValue::Str(mapped.to_string()),
                    });
                }
            }
        }
    }
    out
}

fn validate_resource_context(
    resource: &ContextLayer,
    header: &ContextLayer,
) -> Result<(), NormalizeError> {
    resolve_layers(&[resource, header])
        .map(|_| ())
        .map_err(|_| NormalizeError)
}

fn prepare_record_context(
    attrs: &[Attr],
    resource: &ContextLayer,
    header: &ContextLayer,
) -> Result<(Vec<Attr>, BTreeMap<String, ContextValue>), NormalizeError> {
    let canonical = canonicalize_native_attrs(attrs);
    let record = otlp_context_from_attrs(&canonical);
    let resolved = resolve_layers(&[&record, resource, header]).map_err(|_| NormalizeError)?;
    let mut cleaned = Vec::with_capacity(canonical.len());
    for attr in canonical {
        if !is_context_key(&attr.key) {
            cleaned.push(attr);
        }
    }
    for (key, value) in &resolved {
        if key == "tracepatrol.harness" || key == "tracepatrol.actor" {
            continue;
        }
        let attr_value = match value {
            ContextValue::Number(number) => AttrValue::Int(*number as i64),
            ContextValue::Text(text) => AttrValue::Str(text.clone()),
        };
        cleaned.push(Attr {
            key: key.clone(),
            value: attr_value,
        });
    }
    Ok((cleaned, resolved))
}

fn apply_context_fields(map: &mut Map<String, Value>, context: &BTreeMap<String, ContextValue>) {
    if let Some(ContextValue::Text(harness)) = context.get("tracepatrol.harness") {
        map.insert("harness".to_string(), Value::String(harness.clone()));
    }
    if let Some(ContextValue::Text(actor)) = context.get("tracepatrol.actor") {
        map.insert("actor".to_string(), Value::String(actor.clone()));
    }
}

pub fn normalize_request(
    request: SignalRequest,
    config: &AllowConfig,
    header_pair: Option<&(String, String)>,
    default_pair: Option<&(String, String)>,
    header_context: &ContextLayer,
) -> Result<NormalizedBatch, NormalizeError> {
    match request {
        SignalRequest::Logs(logs) => {
            normalize_logs(logs, config, header_pair, default_pair, header_context)
        }
        SignalRequest::Traces(traces) => {
            normalize_traces(traces, config, header_pair, default_pair, header_context)
        }
        SignalRequest::Metrics(metrics) => {
            normalize_metrics(metrics, config, header_pair, default_pair, header_context)
        }
    }
}

fn resolve_pair(
    resource: Option<&Resource>,
    header_pair: Option<&(String, String)>,
    default_pair: Option<&(String, String)>,
    config: &AllowConfig,
) -> Result<(String, String, Option<String>), NormalizeError> {
    let mut project_attr: Option<String> = None;
    let mut repo_attr: Option<String> = None;
    let mut service: Option<String> = None;
    if let Some(resource) = resource {
        for attr in &resource.attributes {
            if attr.key == "tracepatrol.project" {
                let AttrValue::Str(value) = &attr.value else {
                    return Err(NormalizeError);
                };
                if project_attr.as_deref().is_some_and(|old| old != value) {
                    return Err(NormalizeError);
                }
                project_attr = Some(value.clone());
            } else if attr.key == "tracepatrol.repository" {
                let AttrValue::Str(value) = &attr.value else {
                    return Err(NormalizeError);
                };
                if repo_attr.as_deref().is_some_and(|old| old != value) {
                    return Err(NormalizeError);
                }
                repo_attr = Some(value.clone());
            } else if attr.key == "service.name" {
                if let AttrValue::Str(value) = &attr.value {
                    service = Some(value.clone());
                }
            }
        }
    }
    let resource_pair = match (project_attr, repo_attr) {
        (None, None) => None,
        (Some(project), Some(repository)) => {
            if crate::config::validate_slug(&project).is_err()
                || crate::config::validate_slug(&repository).is_err()
            {
                return Err(NormalizeError);
            }
            config
                .require_pair(&project, &repository)
                .map_err(|_| NormalizeError)?;
            let pair = (project, repository);
            if let Some(header) = header_pair {
                if header != &pair {
                    return Err(NormalizeError);
                }
            }
            Some(pair)
        }
        _ => return Err(NormalizeError),
    };
    let pair = if let Some(pair) = resource_pair {
        pair
    } else if let Some(header) = header_pair {
        header.clone()
    } else if let Some(default) = default_pair {
        default.clone()
    } else {
        return Err(NormalizeError);
    };
    config
        .require_pair(&pair.0, &pair.1)
        .map_err(|_| NormalizeError)?;
    Ok((pair.0, pair.1, service))
}

fn attr_to_json(attr: &Attr) -> Option<Value> {
    match &attr.value {
        AttrValue::Str(text) => Some(Value::String(text.clone())),
        AttrValue::Bool(flag) => Some(Value::Bool(*flag)),
        AttrValue::Int(number) => Some(Value::Number(Number::from(*number))),
        AttrValue::Double(number) => canonical_f64_decimal(*number).ok().map(Value::String),
        AttrValue::Drop => None,
    }
}

fn attributes_json(attrs: &[Attr]) -> Value {
    let mut map = Map::new();
    for attr in attrs {
        if let Some(value) = attr_to_json(attr) {
            map.insert(attr.key.clone(), value);
        }
    }
    Value::Object(map)
}

fn base_map(project: &str, repository: &str, kind: &str, event_time: u64) -> Map<String, Value> {
    let mut map = Map::new();
    map.insert("schema".to_string(), Value::String("trace/1".into()));
    map.insert("project".to_string(), Value::String(project.to_string()));
    map.insert(
        "repository".to_string(),
        Value::String(repository.to_string()),
    );
    map.insert("kind".to_string(), Value::String(kind.to_string()));
    map.insert("event_time".to_string(), Value::Number(event_time.into()));
    map
}

fn normalize_one(
    value: Value,
    config: &AllowConfig,
    pair: &(String, String),
    profile_rejects: &mut Vec<ProfileReason>,
) -> Result<Event, PermanentReject> {
    normalize_value(
        value,
        config,
        IngestMode::Common,
        Some((pair.0.as_str(), pair.1.as_str())),
    )
    .map_err(|error| {
        if let Some(reason) = error.profile_reason() {
            profile_rejects.push(reason);
        }
        PermanentReject::Record
    })
}

/// Per resource/scope profile flags for OTLP records.
#[derive(Clone, Copy)]
struct ProfileScope {
    /// Resource or instrumentation scope carries an exclusive key: reject every record.
    reject_all: bool,
    /// Raw resource `tracepatrol.harness`/`actor` have exact type/domain (no `other` mapping).
    resource_context_exact: bool,
}

fn resource_context_exact(resource: Option<&Resource>) -> bool {
    let Some(resource) = resource else {
        return true;
    };
    let mut map = Map::new();
    for attr in &resource.attributes {
        if attr.key == "tracepatrol.harness" || attr.key == "tracepatrol.actor" {
            if map.contains_key(&attr.key) {
                return false;
            }
            map.insert(attr.key.clone(), attr_to_json(attr).unwrap_or(Value::Null));
        }
    }
    profile::check_raw_context_values(&map).is_ok()
}

/// True when OTLP resource attributes carry a Patrol-exclusive key. Profile keys are only
/// admitted on record/point attributes; a resource-level key rejects every record under it.
fn resource_has_profile_key(resource: Option<&Resource>) -> bool {
    resource.is_some_and(|resource| {
        resource
            .attributes
            .iter()
            .any(|attr| profile::is_exclusive_key(&attr.key))
    })
}

/// Profile validation over the RAW record attributes, before context resolution drops invalid
/// context values (so an invalid `run_id` on a profile record is counted, not silently dropped).
fn profile_precheck(
    attrs: &[Attr],
    scope: ProfileScope,
    context_layers: [&ContextLayer; 2],
) -> Result<(), ProfileReason> {
    let has_key = attrs
        .iter()
        .any(|attr| profile::is_exclusive_key(&attr.key));
    if scope.reject_all {
        return Err(ProfileReason::ShapeInvalid);
    }
    if !has_key {
        return Ok(());
    }
    if !scope.resource_context_exact {
        return Err(ProfileReason::ShapeInvalid);
    }
    let mut map = Map::new();
    for attr in attrs {
        if map.contains_key(&attr.key) {
            return Err(ProfileReason::ShapeInvalid);
        }
        map.insert(attr.key.clone(), attr_to_json(attr).unwrap_or(Value::Null));
    }
    profile::check_attrs(&map, None, true)?;
    profile::check_context_layers(context_layers)
}

fn push_service(map: &mut Map<String, Value>, service: &Option<String>) {
    if let Some(service) = service {
        map.insert("service".to_string(), Value::String(service.clone()));
    }
}

fn normalize_logs(
    request: LogsRequest,
    config: &AllowConfig,
    header_pair: Option<&(String, String)>,
    default_pair: Option<&(String, String)>,
    header_context: &ContextLayer,
) -> Result<NormalizedBatch, NormalizeError> {
    let mut resolved = Vec::new();
    for resource in &request.resources {
        resolved.push(resolve_pair(
            resource.resource.as_ref(),
            header_pair,
            default_pair,
            config,
        )?);
    }
    let mut events = Vec::new();
    let mut rejected = 0u64;
    let mut had_records = false;
    let mut profile_rejects = Vec::new();
    for (resource, (project, repository, service)) in request.resources.iter().zip(resolved) {
        let resource_context = resource
            .resource
            .as_ref()
            .map(|res| otlp_context_from_attrs(&res.attributes))
            .unwrap_or_default();
        validate_resource_context(&resource_context, header_context)?;
        let resource_profile = resource_has_profile_key(resource.resource.as_ref());
        let resource_exact = resource_context_exact(resource.resource.as_ref());
        for scope in &resource.scopes {
            let profile_scope = ProfileScope {
                reject_all: resource_profile || scope.profile_key,
                resource_context_exact: resource_exact,
            };
            for record in &scope.records {
                had_records = true;
                let record = match record {
                    Ok(record) => record,
                    Err(_) => {
                        rejected += 1;
                        continue;
                    }
                };
                if record.severity_number < 0 || record.severity_number > 24 {
                    rejected += 1;
                    continue;
                }
                let event_time = if record.time_unix_nano > 0 {
                    record.time_unix_nano
                } else {
                    record.observed_time_unix_nano
                };
                let mut map = base_map(&project, &repository, "log", event_time);
                if !record.event_name.is_empty() {
                    map.insert("name".to_string(), Value::String(record.event_name.clone()));
                }
                if record.severity_number >= 17 {
                    map.insert("status".to_string(), Value::String("error".into()));
                } else if record.severity_number >= 1 {
                    map.insert("status".to_string(), Value::String("ok".into()));
                }
                match &record.trace_id {
                    Some(bytes) if !bytes.is_empty() => {
                        if bytes.len() != 16 {
                            rejected += 1;
                            continue;
                        }
                        map.insert("trace_id".to_string(), Value::String(hex::encode(bytes)));
                    }
                    _ => {}
                }
                match &record.span_id {
                    Some(bytes) if !bytes.is_empty() => {
                        if bytes.len() != 8 {
                            rejected += 1;
                            continue;
                        }
                        map.insert("span_id".to_string(), Value::String(hex::encode(bytes)));
                    }
                    _ => {}
                }
                if let Err(reason) = profile_precheck(
                    &record.attributes,
                    profile_scope,
                    [&resource_context, header_context],
                ) {
                    rejected += 1;
                    profile_rejects.push(reason);
                    continue;
                }
                let (attrs, context) =
                    prepare_record_context(&record.attributes, &resource_context, header_context)?;
                map.insert("attributes".to_string(), attributes_json(&attrs));
                apply_context_fields(&mut map, &context);
                push_service(&mut map, &service);
                match normalize_one(
                    Value::Object(map),
                    config,
                    &(project.clone(), repository.clone()),
                    &mut profile_rejects,
                ) {
                    Ok(event) => events.push(event),
                    Err(_) => rejected += 1,
                }
            }
        }
    }
    Ok(NormalizedBatch {
        events,
        rejected,
        had_records,
        profile_rejects,
    })
}

fn span_hex(
    bytes: &Option<Vec<u8>>,
    len: usize,
    required: bool,
) -> Result<Option<String>, PermanentReject> {
    match bytes {
        None => {
            if required {
                Err(PermanentReject::Record)
            } else {
                Ok(None)
            }
        }
        Some(bytes) if bytes.is_empty() => {
            if required {
                Err(PermanentReject::Record)
            } else {
                Ok(None)
            }
        }
        Some(bytes) if bytes.len() == len => Ok(Some(hex::encode(bytes))),
        Some(_) => Err(PermanentReject::Record),
    }
}

fn normalize_traces(
    request: TracesRequest,
    config: &AllowConfig,
    header_pair: Option<&(String, String)>,
    default_pair: Option<&(String, String)>,
    header_context: &ContextLayer,
) -> Result<NormalizedBatch, NormalizeError> {
    let mut resolved = Vec::new();
    for resource in &request.resources {
        resolved.push(resolve_pair(
            resource.resource.as_ref(),
            header_pair,
            default_pair,
            config,
        )?);
    }
    let mut events = Vec::new();
    let mut rejected = 0u64;
    let mut had_records = false;
    let mut profile_rejects = Vec::new();
    for (resource, (project, repository, service)) in request.resources.iter().zip(resolved) {
        let resource_context = resource
            .resource
            .as_ref()
            .map(|res| otlp_context_from_attrs(&res.attributes))
            .unwrap_or_default();
        validate_resource_context(&resource_context, header_context)?;
        let resource_profile = resource_has_profile_key(resource.resource.as_ref());
        let resource_exact = resource_context_exact(resource.resource.as_ref());
        for scope in &resource.scopes {
            let profile_scope = ProfileScope {
                reject_all: resource_profile || scope.profile_key,
                resource_context_exact: resource_exact,
            };
            for span in &scope.spans {
                had_records = true;
                let span = match span {
                    Ok(span) => span,
                    Err(_) => {
                        rejected += 1;
                        continue;
                    }
                };
                let trace_id = match span_hex(&span.trace_id, 16, true) {
                    Ok(Some(value)) => value,
                    _ => {
                        rejected += 1;
                        continue;
                    }
                };
                let span_id = match span_hex(&span.span_id, 8, true) {
                    Ok(Some(value)) => value,
                    _ => {
                        rejected += 1;
                        continue;
                    }
                };
                let parent_span_id = match span_hex(&span.parent_span_id, 8, false) {
                    Ok(value) => value,
                    Err(_) => {
                        rejected += 1;
                        continue;
                    }
                };
                let status = match span.status_code {
                    0 => None,
                    1 => Some("ok"),
                    2 => Some("error"),
                    _ => {
                        rejected += 1;
                        continue;
                    }
                };
                if span.end_time_unix_nano < span.start_time_unix_nano {
                    rejected += 1;
                    continue;
                }
                let duration_ms = (span.end_time_unix_nano - span.start_time_unix_nano) / 1_000_000;
                let mut map = base_map(&project, &repository, "span", span.start_time_unix_nano);
                map.insert("trace_id".to_string(), Value::String(trace_id));
                map.insert("span_id".to_string(), Value::String(span_id));
                if let Some(parent) = parent_span_id {
                    map.insert("parent_span_id".to_string(), Value::String(parent));
                }
                map.insert("duration_ms".to_string(), Value::Number(duration_ms.into()));
                if let Some(status) = status {
                    map.insert("status".to_string(), Value::String(status.into()));
                }
                if !span.name.is_empty() {
                    map.insert("name".to_string(), Value::String(span.name.clone()));
                }
                let mut links = Vec::new();
                let mut links_ok = true;
                for link in &span.links {
                    let link_trace = match span_hex(&link.trace_id, 16, true) {
                        Ok(Some(value)) => value,
                        _ => {
                            links_ok = false;
                            break;
                        }
                    };
                    let link_span = match span_hex(&link.span_id, 8, true) {
                        Ok(Some(value)) => value,
                        _ => {
                            links_ok = false;
                            break;
                        }
                    };
                    let mut link_map = Map::new();
                    link_map.insert("trace_id".to_string(), Value::String(link_trace));
                    link_map.insert("span_id".to_string(), Value::String(link_span));
                    links.push(Value::Object(link_map));
                }
                if !links_ok {
                    rejected += 1;
                    continue;
                }
                if !links.is_empty() {
                    map.insert("links".to_string(), Value::Array(links));
                }
                if let Err(reason) = profile_precheck(
                    &span.attributes,
                    profile_scope,
                    [&resource_context, header_context],
                ) {
                    rejected += 1;
                    profile_rejects.push(reason);
                    continue;
                }
                let (attrs, context) =
                    prepare_record_context(&span.attributes, &resource_context, header_context)?;
                map.insert("attributes".to_string(), attributes_json(&attrs));
                apply_context_fields(&mut map, &context);
                push_service(&mut map, &service);
                match normalize_one(
                    Value::Object(map),
                    config,
                    &(project.clone(), repository.clone()),
                    &mut profile_rejects,
                ) {
                    Ok(event) => events.push(event),
                    Err(_) => rejected += 1,
                }
            }
        }
    }
    Ok(NormalizedBatch {
        events,
        rejected,
        had_records,
        profile_rejects,
    })
}

#[allow(clippy::too_many_arguments)]
fn normalize_metric_point(
    project: &str,
    repository: &str,
    service: &Option<String>,
    metric: &Metric,
    point: &NumberPoint,
    instrument: &str,
    temporality: Option<&str>,
    is_monotonic: Option<bool>,
    config: &AllowConfig,
    resource_context: &ContextLayer,
    header_context: &ContextLayer,
    profile_scope: ProfileScope,
    profile_rejects: &mut Vec<ProfileReason>,
) -> Result<Option<Event>, NormalizeError> {
    if let Err(reason) = profile_precheck(
        &point.attributes,
        profile_scope,
        [resource_context, header_context],
    ) {
        profile_rejects.push(reason);
        return Ok(None);
    }
    let value = match &point.value {
        PointValue::Int(number) => number.to_string(),
        PointValue::Double(number) => match canonical_f64_decimal(*number) {
            Ok(value) => value,
            Err(_) => return Ok(None),
        },
    };
    let mut map = base_map(project, repository, "metric", point.time_unix_nano);
    map.insert(
        "metric_name".to_string(),
        Value::String(metric.name.clone()),
    );
    if !metric.unit.is_empty() {
        map.insert("unit".to_string(), Value::String(metric.unit.clone()));
    }
    map.insert(
        "instrument".to_string(),
        Value::String(instrument.to_string()),
    );
    if let Some(temporality) = temporality {
        map.insert(
            "temporality".to_string(),
            Value::String(temporality.to_string()),
        );
    }
    if let Some(is_monotonic) = is_monotonic {
        map.insert("is_monotonic".to_string(), Value::Bool(is_monotonic));
    }
    if point.start_time_unix_nano > 0 {
        map.insert(
            "start_time_unix_nano".to_string(),
            Value::Number(point.start_time_unix_nano.into()),
        );
    }
    map.insert(
        "flags".to_string(),
        Value::Number(Number::from(point.flags)),
    );
    map.insert("value".to_string(), Value::String(value));
    let (attrs, context) =
        prepare_record_context(&point.attributes, resource_context, header_context)?;
    map.insert("attributes".to_string(), attributes_json(&attrs));
    apply_context_fields(&mut map, &context);
    push_service(&mut map, service);
    Ok(normalize_one(
        Value::Object(map),
        config,
        &(project.to_string(), repository.to_string()),
        profile_rejects,
    )
    .ok())
}

fn normalize_metrics(
    request: MetricsRequest,
    config: &AllowConfig,
    header_pair: Option<&(String, String)>,
    default_pair: Option<&(String, String)>,
    header_context: &ContextLayer,
) -> Result<NormalizedBatch, NormalizeError> {
    let mut resolved = Vec::new();
    for resource in &request.resources {
        resolved.push(resolve_pair(
            resource.resource.as_ref(),
            header_pair,
            default_pair,
            config,
        )?);
    }
    let mut events = Vec::new();
    let mut rejected = 0u64;
    let mut had_records = false;
    let mut profile_rejects = Vec::new();
    for (resource, (project, repository, service)) in request.resources.iter().zip(resolved) {
        let resource_context = resource
            .resource
            .as_ref()
            .map(|res| otlp_context_from_attrs(&res.attributes))
            .unwrap_or_default();
        validate_resource_context(&resource_context, header_context)?;
        let resource_profile = resource_has_profile_key(resource.resource.as_ref());
        let resource_exact = resource_context_exact(resource.resource.as_ref());
        for scope in &resource.scopes {
            let profile_scope = ProfileScope {
                reject_all: resource_profile || scope.profile_key,
                resource_context_exact: resource_exact,
            };
            for metric in &scope.metrics {
                match &metric.data {
                    MetricData::Unsupported { point_count } => {
                        if *point_count > 0 {
                            had_records = true;
                            rejected += *point_count as u64;
                        }
                    }
                    MetricData::Gauge { points } => {
                        for point in points {
                            had_records = true;
                            let point = match point {
                                Ok(point) => point,
                                Err(_) => {
                                    rejected += 1;
                                    continue;
                                }
                            };
                            match normalize_metric_point(
                                &project,
                                &repository,
                                &service,
                                metric,
                                point,
                                "gauge",
                                None,
                                None,
                                config,
                                &resource_context,
                                header_context,
                                profile_scope,
                                &mut profile_rejects,
                            )? {
                                Some(event) => events.push(event),
                                None => rejected += 1,
                            }
                        }
                    }
                    MetricData::Sum {
                        points,
                        temporality,
                        is_monotonic,
                    } => {
                        let temporality_text = match temporality {
                            1 => Some("delta"),
                            2 => Some("cumulative"),
                            _ => None,
                        };
                        for point in points {
                            had_records = true;
                            let point = match point {
                                Ok(point) => point,
                                Err(_) => {
                                    rejected += 1;
                                    continue;
                                }
                            };
                            if temporality_text.is_none() {
                                rejected += 1;
                                continue;
                            }
                            match normalize_metric_point(
                                &project,
                                &repository,
                                &service,
                                metric,
                                point,
                                "sum",
                                temporality_text,
                                Some(*is_monotonic),
                                config,
                                &resource_context,
                                header_context,
                                profile_scope,
                                &mut profile_rejects,
                            )? {
                                Some(event) => events.push(event),
                                None => rejected += 1,
                            }
                        }
                    }
                }
            }
        }
    }
    Ok(NormalizedBatch {
        events,
        rejected,
        had_records,
        profile_rejects,
    })
}
