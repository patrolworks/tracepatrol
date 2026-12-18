//! R6.3.1 closed Patrol event profile (`patrol.v1`).
//!
//! An event that carries ANY Patrol-exclusive key (`tracepatrol.profile`,
//! `tracepatrol.visibility`, `tracepatrol.card_ref`, `tracepatrol.stage`) is a profile event and
//! must satisfy the closed `patrol.v1` shape; otherwise it is rejected with a fixed reason and is
//! never admitted through the generic trace/1 path. Events without exclusive keys keep the
//! generic allowlist path unchanged (including the standalone R6.2 `tracepatrol.run_id`).
//!
//! Reasons are fixed static names; no input value is ever carried or echoed.

use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::{Map, Value};

use crate::correlation::{valid_actor, valid_run_id, valid_step, valid_token_type, ContextValue};
use crate::redact::{is_sensitive_key, GEN_AI_KEYS};
use crate::trace1::{Event, Instrument, Kind, Unit};

pub const PROFILE: &str = "patrol.v1";
pub const VISIBILITY_PUBLIC: &str = "public";
pub const VISIBILITY_BLIND: &str = "blind_public";

pub const KEY_PROFILE: &str = "tracepatrol.profile";
pub const KEY_VISIBILITY: &str = "tracepatrol.visibility";
pub const KEY_CARD_REF: &str = "tracepatrol.card_ref";
pub const KEY_STAGE: &str = "tracepatrol.stage";

/// Keys whose presence (anywhere in an event) switches it to the closed profile path.
pub const EXCLUSIVE_KEYS: &[&str] = &[KEY_PROFILE, KEY_VISIBILITY, KEY_CARD_REF, KEY_STAGE];

pub const STAGES: &[&str] = &[
    "spec",
    "spec-review",
    "plan",
    "plan-review",
    "build",
    "build-review",
    "dispatch",
    "outbox",
    "runtime",
    "other",
];

/// Exact metric names of the profile (gauges). Each must also be present in the receiver's
/// `allowed_names` (exact entries, no wildcard) or the point is permanently rejected.
pub const METRICS: &[(&str, Unit)] = &[
    ("patrol.card.duration_ms", Unit::Ms),
    ("patrol.review.rework_count", Unit::One),
    ("patrol.execution.count", Unit::One),
];

/// Fixed capability list (static; never derived from config/limits/token).
pub const CAPABILITIES: &[&str] = &[
    "trace.ingest.http.ndjson",
    "trace.query.export",
    "flow.stage.v1",
    "flow.card_ref.v1",
    "patrol.profile.v1",
];

/// Attribute keys admitted inside a profile event (besides the exclusive keys).
const PROFILE_SHARED_ATTRS: &[&str] = &[
    "tracepatrol.project",
    "tracepatrol.repository",
    "tracepatrol.issue",
    "tracepatrol.pr",
    "tracepatrol.step",
    "tracepatrol.run_id",
    "tracepatrol.token.type",
];

/// Context keys resolved by the receiver to the public top-level `harness`/`actor` enums.
const CONTEXT_ATTRS: &[&str] = &["tracepatrol.harness", "tracepatrol.actor"];

/// Known generic keys that are explicitly forbidden inside a profile event.
const PROFILE_FORBIDDEN_ATTRS: &[&str] = &[
    "tracepatrol.card",
    "tracepatrol.session_id",
    "tracepatrol.terminal",
    "http.request.method",
    "http.route",
    "http.response.status_code",
    "db.system",
    "db.operation.name",
    "db.namespace",
    "tool.name",
    "tool.outcome",
    "error.type",
];

/// Top-level keys allowed for every profile event.
const PROFILE_TOP_LEVEL: &[&str] = &[
    "schema",
    "project",
    "repository",
    "kind",
    "event_time",
    "id",
    "harness",
    "actor",
    "outcome",
    "attributes",
];

/// Extra top-level keys allowed for profile metrics.
const PROFILE_METRIC_TOP_LEVEL: &[&str] = &[
    "metric_name",
    "instrument",
    "unit",
    "value",
    "flags",
    "start_time_unix_nano",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProfileReason {
    StageInvalid,
    ShapeInvalid,
    VisibilityBlind,
    VisibilityMissing,
    VisibilityUnknown,
    ProfileMissing,
    ProfileUnknown,
    AttrForbidden,
    AttrUnknown,
    CardRefInvalid,
    RunIdInvalid,
    MetricInvalid,
}

impl ProfileReason {
    pub const ALL: [ProfileReason; 12] = [
        Self::StageInvalid,
        Self::ShapeInvalid,
        Self::VisibilityBlind,
        Self::VisibilityMissing,
        Self::VisibilityUnknown,
        Self::ProfileMissing,
        Self::ProfileUnknown,
        Self::AttrForbidden,
        Self::AttrUnknown,
        Self::CardRefInvalid,
        Self::RunIdInvalid,
        Self::MetricInvalid,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::StageInvalid => "stage_invalid",
            Self::ShapeInvalid => "shape_invalid",
            Self::VisibilityBlind => "visibility_blind",
            Self::VisibilityMissing => "visibility_missing",
            Self::VisibilityUnknown => "visibility_unknown",
            Self::ProfileMissing => "profile_missing",
            Self::ProfileUnknown => "profile_unknown",
            Self::AttrForbidden => "attr_forbidden",
            Self::AttrUnknown => "attr_unknown",
            Self::CardRefInvalid => "card_ref_invalid",
            Self::RunIdInvalid => "run_id_invalid",
            Self::MetricInvalid => "metric_invalid",
        }
    }

    fn index(self) -> usize {
        Self::ALL
            .iter()
            .position(|reason| *reason == self)
            .unwrap_or(0)
    }
}

pub fn valid_card_ref(text: &str) -> bool {
    text.len() == 35
        && text.starts_with("cr-")
        && text.as_bytes()[3..]
            .iter()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(byte))
}

/// Exact harness enum (no `other` fallback for unknown values inside the profile).
pub fn valid_harness_exact(text: &str) -> bool {
    crate::correlation::HARNESSES.contains(&text)
}

const OUTCOMES: &[&str] = &["ok", "error", "cancelled", "unknown"];

/// Profile check of raw OTLP resource context attributes (`tracepatrol.harness`/`actor`):
/// exact type/domain, no silent `other` mapping or drop.
pub fn check_raw_context_values(attrs: &Map<String, Value>) -> Result<(), ProfileReason> {
    for (key, value) in attrs {
        let ok = match key.as_str() {
            "tracepatrol.harness" => value.as_str().is_some_and(valid_harness_exact),
            "tracepatrol.actor" => value.as_str().is_some_and(valid_actor),
            _ => true,
        };
        if !ok {
            return Err(ProfileReason::ShapeInvalid);
        }
    }
    Ok(())
}

pub fn valid_stage(text: &str) -> bool {
    STAGES.contains(&text)
}

pub fn is_exclusive_key(key: &str) -> bool {
    EXCLUSIVE_KEYS.contains(&key)
}

pub fn metric_unit(name: &str) -> Option<Unit> {
    METRICS
        .iter()
        .find(|(metric, _)| *metric == name)
        .map(|(_, unit)| *unit)
}

/// True when the raw event (top-level or `attributes`) carries any exclusive profile key.
pub fn is_profile_event(obj: &Map<String, Value>) -> bool {
    if obj.keys().any(|key| is_exclusive_key(key)) {
        return true;
    }
    match obj.get("attributes") {
        Some(Value::Object(attrs)) => attrs.keys().any(|key| is_exclusive_key(key)),
        _ => false,
    }
}

fn positive_u64(value: &Value) -> bool {
    value
        .as_u64()
        .is_some_and(|number| number >= 1 && number <= i64::MAX as u64)
}

/// Validate the raw (pre-normalization) profile event. Must only be called for profile events
/// (see [`is_profile_event`]). Order of checks is fixed so each event maps to one reason:
/// visibility, profile, attribute keys, card_ref, stage, run_id, then shape/metric.
///
/// `allow_store` admits the export `store` envelope (`--from-export`); `allow_context_attrs`
/// admits `tracepatrol.harness`/`tracepatrol.actor` attributes before the receiver resolves them
/// to the top-level public enums (after resolution they must no longer be attributes).
pub fn check_raw(
    obj: &Map<String, Value>,
    allow_store: bool,
    allow_context_attrs: bool,
) -> Result<(), ProfileReason> {
    // Exclusive keys at top level are not part of the shape: they belong in `attributes`.
    if obj.keys().any(|key| is_exclusive_key(key)) {
        return Err(ProfileReason::ShapeInvalid);
    }
    let attrs = match obj.get("attributes") {
        Some(Value::Object(attrs)) => attrs,
        _ => return Err(ProfileReason::ShapeInvalid),
    };
    let pair = match (
        obj.get("project").and_then(Value::as_str),
        obj.get("repository").and_then(Value::as_str),
    ) {
        (Some(project), Some(repository)) => Some((project, repository)),
        _ => return Err(ProfileReason::ShapeInvalid),
    };
    check_attrs(attrs, pair, allow_context_attrs)?;
    check_top_level(obj, allow_store)
}

/// Attribute-level profile validation (also used on raw OTLP record attributes, before the
/// receiver drops invalid context values). `pair` = event project/repository when known.
pub fn check_attrs(
    attrs: &Map<String, Value>,
    pair: Option<(&str, &str)>,
    allow_context_attrs: bool,
) -> Result<(), ProfileReason> {
    match attrs.get(KEY_VISIBILITY) {
        None => return Err(ProfileReason::VisibilityMissing),
        Some(Value::String(text)) if text == VISIBILITY_PUBLIC => {}
        Some(Value::String(text)) if text == VISIBILITY_BLIND => {
            return Err(ProfileReason::VisibilityBlind)
        }
        Some(_) => return Err(ProfileReason::VisibilityUnknown),
    }
    match attrs.get(KEY_PROFILE) {
        None => return Err(ProfileReason::ProfileMissing),
        Some(Value::String(text)) if text == PROFILE => {}
        Some(_) => return Err(ProfileReason::ProfileUnknown),
    }
    let mut forbidden = false;
    let mut unknown = false;
    for key in attrs.keys() {
        if is_exclusive_key(key) || PROFILE_SHARED_ATTRS.contains(&key.as_str()) {
            continue;
        }
        if CONTEXT_ATTRS.contains(&key.as_str()) {
            if allow_context_attrs {
                continue;
            }
            return Err(ProfileReason::ShapeInvalid);
        }
        if is_sensitive_key(key)
            || key.starts_with("gen_ai.")
            || GEN_AI_KEYS.contains(&key.as_str())
            || PROFILE_FORBIDDEN_ATTRS.contains(&key.as_str())
        {
            forbidden = true;
        } else {
            unknown = true;
        }
    }
    if forbidden {
        return Err(ProfileReason::AttrForbidden);
    }
    if unknown {
        return Err(ProfileReason::AttrUnknown);
    }
    match attrs.get(KEY_CARD_REF) {
        Some(Value::String(text)) if valid_card_ref(text) => {}
        _ => return Err(ProfileReason::CardRefInvalid),
    }
    match attrs.get(KEY_STAGE) {
        Some(Value::String(text)) if valid_stage(text) => {}
        _ => return Err(ProfileReason::StageInvalid),
    }
    if let Some(raw) = attrs.get("tracepatrol.run_id") {
        if !raw.as_str().is_some_and(valid_run_id) {
            return Err(ProfileReason::RunIdInvalid);
        }
    }
    // Remaining shared attributes must be valid typed values (never silently dropped here).
    for (key, value) in attrs {
        let ok = match key.as_str() {
            "tracepatrol.project" => value
                .as_str()
                .is_some_and(|text| pair.is_none_or(|(project, _)| project == text)),
            "tracepatrol.repository" => value
                .as_str()
                .is_some_and(|text| pair.is_none_or(|(_, repository)| repository == text)),
            "tracepatrol.issue" | "tracepatrol.pr" => positive_u64(value),
            "tracepatrol.step" => value.as_str().is_some_and(valid_step),
            "tracepatrol.token.type" => value.as_str().is_some_and(valid_token_type),
            "tracepatrol.actor" => value.as_str().is_some_and(valid_actor),
            "tracepatrol.harness" => value.as_str().is_some_and(valid_harness_exact),
            _ => true,
        };
        if !ok {
            return Err(ProfileReason::ShapeInvalid);
        }
    }
    Ok(())
}

/// A profile event must not silently lose context: an invalid context value supplied by a
/// header (or OTLP resource) layer would otherwise be dropped by resolution. Each layer maps a
/// context key to `None` when that source value was invalid.
pub fn check_context_layers<'a, I>(layers: I) -> Result<(), ProfileReason>
where
    I: IntoIterator<Item = &'a std::collections::BTreeMap<String, Option<ContextValue>>>,
{
    let mut shape = false;
    for layer in layers {
        for (key, value) in layer {
            if value.is_none() {
                if key == "tracepatrol.run_id" {
                    return Err(ProfileReason::RunIdInvalid);
                }
                shape = true;
            }
        }
    }
    if shape {
        return Err(ProfileReason::ShapeInvalid);
    }
    Ok(())
}

/// Closed top-level shape of a profile event (kind log|metric, gauge metrics only).
pub fn check_top_level(obj: &Map<String, Value>, allow_store: bool) -> Result<(), ProfileReason> {
    let kind = obj.get("kind").and_then(Value::as_str);
    let is_metric = match kind {
        Some("log") => false,
        Some("metric") => true,
        _ => return Err(ProfileReason::ShapeInvalid),
    };
    // Top-level public enums are validated on the RAW value (type and exact domain) before any
    // context resolution could drop them or map an unknown harness to `other`.
    let top_ok = obj
        .get("harness")
        .is_none_or(|value| value.as_str().is_some_and(valid_harness_exact))
        && obj
            .get("actor")
            .is_none_or(|value| value.as_str().is_some_and(valid_actor))
        && obj
            .get("outcome")
            .is_none_or(|value| value.as_str().is_some_and(|text| OUTCOMES.contains(&text)))
        && obj.get("id").is_none_or(Value::is_string)
        && obj
            .get("event_time")
            .is_some_and(|value| value.as_u64().is_some());
    if !top_ok {
        return Err(ProfileReason::ShapeInvalid);
    }
    for key in obj.keys() {
        let allowed = PROFILE_TOP_LEVEL.contains(&key.as_str())
            || (is_metric && PROFILE_METRIC_TOP_LEVEL.contains(&key.as_str()))
            || (allow_store && key == "store");
        if !allowed {
            if is_metric && (key == "temporality" || key == "is_monotonic") {
                return Err(ProfileReason::MetricInvalid);
            }
            return Err(ProfileReason::ShapeInvalid);
        }
    }
    if is_metric {
        let name = obj.get("metric_name").and_then(Value::as_str);
        let Some(expected_unit) = name.and_then(metric_unit) else {
            return Err(ProfileReason::MetricInvalid);
        };
        if obj.get("instrument").and_then(Value::as_str) != Some("gauge") {
            return Err(ProfileReason::MetricInvalid);
        }
        if obj.get("unit").and_then(Value::as_str) != Some(expected_unit.as_str()) {
            return Err(ProfileReason::MetricInvalid);
        }
        if obj
            .get("flags")
            .is_some_and(|flags| flags.as_u64() != Some(0))
        {
            return Err(ProfileReason::MetricInvalid);
        }
        if obj
            .get("start_time_unix_nano")
            .is_some_and(|start| start.as_u64() != Some(0))
        {
            return Err(ProfileReason::MetricInvalid);
        }
    }
    Ok(())
}

/// Post-normalization check of an accepted profile event: every profile attribute survived
/// typed normalization (nothing silently dropped) and metric values are whole numbers.
pub fn check_normalized(event: &Event, raw_attr_count: usize) -> Result<(), ProfileReason> {
    if event.attributes.len() != raw_attr_count {
        return Err(ProfileReason::ShapeInvalid);
    }
    // `run_id` is required (Rev.3 §3) once context is resolved: it may come from the event
    // attributes or a valid context source (header on `/v1/trace`, OTLP resource/header).
    if !event
        .attributes
        .get("tracepatrol.run_id")
        .and_then(Value::as_str)
        .is_some_and(valid_run_id)
    {
        return Err(ProfileReason::RunIdInvalid);
    }
    match event.kind {
        Kind::Log => Ok(()),
        Kind::Metric => {
            let unit_ok = event
                .metric_name
                .as_deref()
                .and_then(metric_unit)
                .is_some_and(|unit| event.unit == Some(unit));
            let value_ok = event.value.as_deref().is_some_and(|value| {
                !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit())
            });
            if unit_ok
                && value_ok
                && event.instrument == Some(Instrument::Gauge)
                && event.temporality.is_none()
                && event.is_monotonic.is_none()
            {
                Ok(())
            } else {
                Err(ProfileReason::MetricInvalid)
            }
        }
        Kind::Span => Err(ProfileReason::ShapeInvalid),
    }
}

/// Typed normalization for the exclusive keys inside the attribute allowlist.
pub fn normalize_exclusive_attr(key: &str, value: &Value) -> Option<Value> {
    let text = value.as_str()?;
    let ok = match key {
        KEY_PROFILE => text == PROFILE,
        KEY_VISIBILITY => text == VISIBILITY_PUBLIC,
        KEY_CARD_REF => valid_card_ref(text),
        KEY_STAGE => valid_stage(text),
        _ => false,
    };
    ok.then(|| Value::String(text.to_string()))
}

/// Sanitized in-memory counters of the serving process (`GET /v1/profile/counters`).
/// Values are counts only; no input value, id, token or config is ever recorded.
#[derive(Default)]
pub struct ProfileCounters {
    reasons: [AtomicU64; 12],
    conflict_400: AtomicU64,
    duplicates: AtomicU64,
    accepted: AtomicU64,
}

impl ProfileCounters {
    pub fn record(&self, reason: ProfileReason) {
        self.reasons[reason.index()].fetch_add(1, Ordering::Relaxed);
    }

    pub fn record_conflict(&self) {
        self.conflict_400.fetch_add(1, Ordering::Relaxed);
    }

    pub fn record_ingest(&self, accepted: usize, duplicates: usize) {
        self.accepted.fetch_add(accepted as u64, Ordering::Relaxed);
        self.duplicates
            .fetch_add(duplicates as u64, Ordering::Relaxed);
    }

    pub fn to_json(&self) -> Value {
        let mut counters = Map::new();
        for reason in ProfileReason::ALL {
            counters.insert(
                reason.as_str().to_string(),
                Value::Number(self.reasons[reason.index()].load(Ordering::Relaxed).into()),
            );
        }
        counters.insert(
            "conflict_400".to_string(),
            Value::Number(self.conflict_400.load(Ordering::Relaxed).into()),
        );
        counters.insert(
            "duplicates".to_string(),
            Value::Number(self.duplicates.load(Ordering::Relaxed).into()),
        );
        counters.insert(
            "accepted".to_string(),
            Value::Number(self.accepted.load(Ordering::Relaxed).into()),
        );
        let mut root = Map::new();
        root.insert(
            "schema".to_string(),
            Value::String("tracepatrol.profile_counters/1".to_string()),
        );
        root.insert("counters".to_string(), Value::Object(counters));
        Value::Object(root)
    }
}

pub fn capabilities_json() -> Value {
    serde_json::json!({
        "schema": "tracepatrol.capabilities/1",
        "service": "tracepatrol",
        "protocol": "trace/1",
        "schema_version": 1,
        "capabilities": CAPABILITIES,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn base() -> Map<String, Value> {
        json!({
            "schema": "trace/1", "project": "p", "repository": "r", "kind": "log",
            "event_time": 1,
            "attributes": {
                "tracepatrol.profile": "patrol.v1",
                "tracepatrol.visibility": "public",
                "tracepatrol.card_ref": format!("cr-{}", "a".repeat(32)),
                "tracepatrol.stage": "build"
            }
        })
        .as_object()
        .unwrap()
        .clone()
    }

    fn set_attr(obj: &mut Map<String, Value>, key: &str, value: Value) {
        obj.get_mut("attributes")
            .unwrap()
            .as_object_mut()
            .unwrap()
            .insert(key.to_string(), value);
    }

    #[test]
    fn card_ref_format() {
        assert!(valid_card_ref(&format!(
            "cr-{}",
            "0123456789abcdef".repeat(2)
        )));
        assert!(!valid_card_ref(&format!("cr-{}", "A".repeat(32))));
        assert!(!valid_card_ref(&format!("cr-{}", "a".repeat(31))));
        assert!(!valid_card_ref(&format!("cx-{}", "a".repeat(32))));
        assert!(!valid_card_ref("42"));
    }

    #[test]
    fn reasons_are_fixed_and_ordered() {
        let ok = base();
        assert!(is_profile_event(&ok));
        assert_eq!(check_raw(&ok, false, false), Ok(()));
        let mut blind = base();
        set_attr(&mut blind, KEY_VISIBILITY, json!("blind_public"));
        set_attr(&mut blind, "gen_ai.prompt", json!("x"));
        assert_eq!(
            check_raw(&blind, false, false),
            Err(ProfileReason::VisibilityBlind)
        );
        let mut stage = base();
        set_attr(&mut stage, KEY_STAGE, json!("deploy"));
        assert_eq!(
            check_raw(&stage, false, false),
            Err(ProfileReason::StageInvalid)
        );
        let mut card = base();
        set_attr(&mut card, "tracepatrol.card", json!(7));
        assert_eq!(
            check_raw(&card, false, false),
            Err(ProfileReason::AttrForbidden)
        );
        let mut run = base();
        set_attr(&mut run, "tracepatrol.run_id", json!("abc"));
        assert_eq!(
            check_raw(&run, false, false),
            Err(ProfileReason::RunIdInvalid)
        );
    }

    #[test]
    fn counters_json_has_only_fixed_keys() {
        let counters = ProfileCounters::default();
        counters.record(ProfileReason::StageInvalid);
        let value = counters.to_json();
        assert_eq!(value["counters"]["stage_invalid"], 1);
        assert_eq!(value["counters"].as_object().unwrap().len(), 15);
    }
}
