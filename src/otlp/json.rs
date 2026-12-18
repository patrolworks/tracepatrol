//! OTLP JSON decoder into the shared wire-independent model.

use serde_json::{Map, Value};

use crate::json::parse_strict;

use super::model::*;

enum PErr {
    Request,
    Permanent,
}

impl From<NormalizeError> for PErr {
    fn from(_: NormalizeError) -> Self {
        Self::Request
    }
}

type PResult<T> = Result<T, PErr>;

fn check_len(text: &str, limits: &Limits) -> PResult<()> {
    check_string(text, limits).map_err(|_| PErr::Request)
}

fn parse_u64_value(value: &Value) -> Option<u64> {
    match value {
        Value::Number(number) => number.as_u64(),
        Value::String(text) => {
            if !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit()) {
                text.parse::<u64>().ok()
            } else {
                None
            }
        }
        _ => None,
    }
}

fn parse_i64_value(value: &Value) -> Option<i64> {
    match value {
        Value::Number(number) => number.as_i64(),
        Value::String(text) => text.parse::<i64>().ok(),
        _ => None,
    }
}

fn opt_u64(obj: &Map<String, Value>, key: &str) -> PResult<u64> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(0),
        Some(value) => parse_u64_value(value).ok_or(PErr::Permanent),
    }
}

fn opt_string(obj: &Map<String, Value>, key: &str, limits: &Limits) -> PResult<String> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(String::new()),
        Some(Value::String(text)) => {
            check_len(text, limits)?;
            Ok(text.clone())
        }
        Some(_) => Err(PErr::Request),
    }
}

fn decode_hex(value: Option<&Value>, limits: &Limits) -> PResult<Option<Vec<u8>>> {
    let Some(value) = value else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    let Value::String(text) = value else {
        return Err(PErr::Permanent);
    };
    if text.is_empty() {
        return Ok(None);
    }
    check_len(text, limits)?;
    if text.len() % 2 != 0 {
        return Err(PErr::Permanent);
    }
    hex::decode(text).map(Some).map_err(|_| PErr::Permanent)
}

fn decode_value(value: Option<&Value>, limits: &Limits, depth: usize) -> PResult<AttrValue> {
    if depth > limits.max_depth {
        return Err(PErr::Request);
    }
    let Some(Value::Object(obj)) = value else {
        return Ok(AttrValue::Drop);
    };
    if let Some(Value::String(text)) = obj.get("stringValue") {
        check_len(text, limits)?;
        return Ok(AttrValue::Str(text.clone()));
    }
    if let Some(Value::Bool(flag)) = obj.get("boolValue") {
        return Ok(AttrValue::Bool(*flag));
    }
    if let Some(raw) = obj.get("intValue") {
        if let Some(number) = parse_i64_value(raw) {
            return Ok(AttrValue::Int(number));
        }
        return Ok(AttrValue::Drop);
    }
    if let Some(raw) = obj.get("doubleValue") {
        if let Some(number) = raw.as_f64() {
            if number.is_finite() {
                return Ok(AttrValue::Double(number));
            }
        }
        return Ok(AttrValue::Drop);
    }
    if let Some(raw) = obj.get("arrayValue") {
        if let Some(Value::Object(array)) = Some(raw) {
            if let Some(Value::Array(items)) = array.get("values") {
                for item in items {
                    let _ = decode_value(Some(item), limits, depth + 1)?;
                }
            }
        }
        return Ok(AttrValue::Drop);
    }
    if let Some(raw) = obj.get("kvlistValue") {
        if let Some(Value::Object(list)) = Some(raw) {
            if let Some(Value::Array(items)) = list.get("values") {
                for item in items {
                    if let Some(Value::Object(entry)) = Some(item) {
                        if let Some(Value::String(key)) = entry.get("key") {
                            check_len(key, limits)?;
                        }
                        let _ = decode_value(entry.get("value"), limits, depth + 1)?;
                    } else {
                        let _ = decode_value(Some(item), limits, depth + 1)?;
                    }
                }
            }
        }
        return Ok(AttrValue::Drop);
    }
    if let Some(Value::String(text)) = obj.get("bytesValue") {
        check_len(text, limits)?;
        return Ok(AttrValue::Drop);
    }
    Ok(AttrValue::Drop)
}

fn decode_attrs(obj: &Map<String, Value>, limits: &Limits) -> PResult<Vec<Attr>> {
    let Some(value) = obj.get("attributes") else {
        return Ok(Vec::new());
    };
    if value.is_null() {
        return Ok(Vec::new());
    }
    let Value::Array(items) = value else {
        return Err(PErr::Request);
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let Value::Object(entry) = item else {
            return Err(PErr::Request);
        };
        let key = match entry.get("key") {
            Some(Value::String(text)) => {
                check_len(text, limits)?;
                text.clone()
            }
            _ => String::new(),
        };
        let value = decode_value(entry.get("value"), limits, 1)?;
        out.push(Attr { key, value });
    }
    Ok(out)
}

fn decode_resource(obj: Option<&Map<String, Value>>, limits: &Limits) -> PResult<Option<Resource>> {
    let Some(obj) = obj else {
        return Ok(None);
    };
    Ok(Some(Resource {
        attributes: decode_attrs(obj, limits)?,
    }))
}

/// Returns true when the scope attributes carry a Patrol-exclusive key (R6.3.1).
fn decode_scope(scope: Option<&Map<String, Value>>, limits: &Limits) -> PResult<bool> {
    if let Some(scope) = scope {
        let _ = opt_string(scope, "name", limits)?;
        let _ = opt_string(scope, "version", limits)?;
        let attrs = decode_attrs(scope, limits)?;
        return Ok(attrs
            .iter()
            .any(|attr| crate::profile::is_exclusive_key(&attr.key)));
    }
    Ok(false)
}

fn decode_log_record(obj: &Map<String, Value>, limits: &Limits) -> PResult<LogRecord> {
    let time_unix_nano = opt_u64(obj, "timeUnixNano")?;
    let observed_time_unix_nano = opt_u64(obj, "observedTimeUnixNano")?;
    let severity_number = match obj.get("severityNumber") {
        None | Some(Value::Null) => 0,
        Some(value) => parse_i64_value(value)
            .and_then(|number| i32::try_from(number).ok())
            .ok_or(PErr::Permanent)?,
    };
    let event_name = opt_string(obj, "eventName", limits)?;
    let _ = opt_string(obj, "severityText", limits)?;
    let trace_id = decode_hex(obj.get("traceId"), limits)?;
    let span_id = decode_hex(obj.get("spanId"), limits)?;
    let attributes = decode_attrs(obj, limits)?;
    Ok(LogRecord {
        time_unix_nano,
        observed_time_unix_nano,
        severity_number,
        event_name,
        attributes,
        trace_id,
        span_id,
    })
}

fn decode_link(obj: &Map<String, Value>, limits: &Limits) -> PResult<SpanLink> {
    Ok(SpanLink {
        trace_id: decode_hex(obj.get("traceId"), limits)?,
        span_id: decode_hex(obj.get("spanId"), limits)?,
    })
}

fn decode_span(obj: &Map<String, Value>, limits: &Limits) -> PResult<SpanRecord> {
    let trace_id = decode_hex(obj.get("traceId"), limits)?;
    let span_id = decode_hex(obj.get("spanId"), limits)?;
    let parent_span_id = decode_hex(obj.get("parentSpanId"), limits)?;
    let name = opt_string(obj, "name", limits)?;
    let start_time_unix_nano = opt_u64(obj, "startTimeUnixNano")?;
    let end_time_unix_nano = opt_u64(obj, "endTimeUnixNano")?;
    let status_code = match obj.get("status") {
        None | Some(Value::Null) => 0,
        Some(Value::Object(status)) => match status.get("code") {
            None | Some(Value::Null) => 0,
            Some(value) => parse_i64_value(value)
                .and_then(|number| i32::try_from(number).ok())
                .ok_or(PErr::Permanent)?,
        },
        Some(_) => return Err(PErr::Request),
    };
    let attributes = decode_attrs(obj, limits)?;
    let mut links = Vec::new();
    if let Some(value) = obj.get("links") {
        if !value.is_null() {
            let Value::Array(items) = value else {
                return Err(PErr::Request);
            };
            for item in items {
                let Value::Object(link) = item else {
                    return Err(PErr::Request);
                };
                links.push(decode_link(link, limits)?);
            }
        }
    }
    Ok(SpanRecord {
        trace_id,
        span_id,
        parent_span_id,
        name,
        start_time_unix_nano,
        end_time_unix_nano,
        status_code,
        attributes,
        links,
    })
}

fn decode_number_point(obj: &Map<String, Value>, limits: &Limits) -> PResult<NumberPoint> {
    if let Some(value) = obj.get("exemplars") {
        if value.as_array().is_some_and(|items| !items.is_empty()) {
            return Err(PErr::Permanent);
        }
    }
    let attributes = decode_attrs(obj, limits)?;
    let start_time_unix_nano = opt_u64(obj, "startTimeUnixNano")?;
    let time_unix_nano = opt_u64(obj, "timeUnixNano")?;
    let flags = match obj.get("flags") {
        None | Some(Value::Null) => 0u32,
        Some(value) => parse_u64_value(value)
            .and_then(|number| u32::try_from(number).ok())
            .ok_or(PErr::Permanent)?,
    };
    let as_int = obj.get("asInt");
    let as_double = obj.get("asDouble");
    let has_int = as_int.is_some();
    let has_double = as_double.is_some();
    if has_int == has_double {
        return Err(PErr::Permanent);
    }
    let value = if let Some(raw) = as_int {
        PointValue::Int(parse_i64_value(raw).ok_or(PErr::Permanent)?)
    } else if let Some(raw) = as_double {
        let Value::Number(number) = raw else {
            return Err(PErr::Permanent);
        };
        let float = number
            .as_f64()
            .filter(|value| value.is_finite())
            .ok_or(PErr::Permanent)?;
        PointValue::Double(float)
    } else {
        return Err(PErr::Permanent);
    };
    Ok(NumberPoint {
        attributes,
        start_time_unix_nano,
        time_unix_nano,
        flags,
        value,
    })
}

fn array_field<'a>(obj: &'a Map<String, Value>, key: &str) -> PResult<&'a [Value]> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(&[]),
        Some(Value::Array(items)) => Ok(items.as_slice()),
        Some(_) => Err(PErr::Request),
    }
}

fn decode_metric(obj: &Map<String, Value>, limits: &Limits) -> PResult<Metric> {
    let name = opt_string(obj, "name", limits)?;
    let unit = opt_string(obj, "unit", limits)?;
    let data_keys = [
        "gauge",
        "sum",
        "histogram",
        "exponentialHistogram",
        "summary",
    ];
    let present: Vec<&str> = data_keys
        .iter()
        .copied()
        .filter(|key| obj.get(*key).is_some_and(|value| !value.is_null()))
        .collect();
    let data = match present.as_slice() {
        [] => MetricData::Unsupported { point_count: 0 },
        ["gauge"] => {
            let Value::Object(gauge) = obj.get("gauge").unwrap() else {
                return Err(PErr::Request);
            };
            let items = array_field(gauge, "dataPoints")?;
            let mut points = Vec::with_capacity(items.len());
            for item in items {
                let Value::Object(point) = item else {
                    return Err(PErr::Request);
                };
                points.push(match decode_number_point(point, limits) {
                    Ok(point) => Ok(point),
                    Err(PErr::Request) => return Err(PErr::Request),
                    Err(PErr::Permanent) => Err(PermanentReject::Record),
                });
            }
            MetricData::Gauge { points }
        }
        ["sum"] => {
            let Value::Object(sum) = obj.get("sum").unwrap() else {
                return Err(PErr::Request);
            };
            let items = array_field(sum, "dataPoints")?;
            let mut points = Vec::with_capacity(items.len());
            for item in items {
                let Value::Object(point) = item else {
                    return Err(PErr::Request);
                };
                points.push(match decode_number_point(point, limits) {
                    Ok(point) => Ok(point),
                    Err(PErr::Request) => return Err(PErr::Request),
                    Err(PErr::Permanent) => Err(PermanentReject::Record),
                });
            }
            let temporality = match sum.get("aggregationTemporality") {
                None | Some(Value::Null) => 0,
                Some(value) => parse_i64_value(value)
                    .and_then(|number| i32::try_from(number).ok())
                    .unwrap_or(-1),
            };
            let is_monotonic = sum
                .get("isMonotonic")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            MetricData::Sum {
                points,
                temporality,
                is_monotonic,
            }
        }
        keys if keys
            .iter()
            .all(|key| matches!(*key, "histogram" | "exponentialHistogram" | "summary"))
            && !keys.is_empty() =>
        {
            let mut point_count = 0usize;
            for key in keys {
                if let Some(Value::Object(data)) = obj.get(*key) {
                    if let Some(Value::Array(items)) = data.get("dataPoints") {
                        point_count += items.len();
                    }
                }
            }
            MetricData::Unsupported { point_count }
        }
        _ => {
            let mut point_count = 0usize;
            for key in present {
                if let Some(Value::Object(data)) = obj.get(key) {
                    if let Some(Value::Array(items)) = data.get("dataPoints") {
                        point_count += items.len();
                    }
                }
            }
            MetricData::Unsupported { point_count }
        }
    };
    Ok(Metric { name, unit, data })
}

pub fn decode(
    signal: Signal,
    bytes: &[u8],
    limits: &Limits,
) -> Result<SignalRequest, NormalizeError> {
    let value = parse_strict(bytes).map_err(|_| NormalizeError)?;
    let Value::Object(root) = value else {
        return Err(NormalizeError);
    };
    match signal {
        Signal::Logs => {
            let items = array_field(&root, "resourceLogs").map_err(|_| NormalizeError)?;
            let mut resources = Vec::with_capacity(items.len());
            for item in items {
                let Value::Object(resource_logs) = item else {
                    return Err(NormalizeError);
                };
                let resource = decode_resource(
                    resource_logs.get("resource").and_then(Value::as_object),
                    limits,
                )
                .map_err(|_| NormalizeError)?;
                let scopes_items =
                    array_field(resource_logs, "scopeLogs").map_err(|_| NormalizeError)?;
                let mut scopes = Vec::with_capacity(scopes_items.len());
                for scope_item in scopes_items {
                    let Value::Object(scope_logs) = scope_item else {
                        return Err(NormalizeError);
                    };
                    let profile_key =
                        decode_scope(scope_logs.get("scope").and_then(Value::as_object), limits)
                            .map_err(|_| NormalizeError)?;
                    let records_items =
                        array_field(scope_logs, "logRecords").map_err(|_| NormalizeError)?;
                    let mut records = Vec::with_capacity(records_items.len());
                    for record in records_items {
                        let Value::Object(record_obj) = record else {
                            return Err(NormalizeError);
                        };
                        records.push(match decode_log_record(record_obj, limits) {
                            Ok(record) => Ok(record),
                            Err(PErr::Request) => return Err(NormalizeError),
                            Err(PErr::Permanent) => Err(PermanentReject::Record),
                        });
                    }
                    scopes.push(LogsScope {
                        records,
                        profile_key,
                    });
                }
                resources.push(LogsResource { resource, scopes });
            }
            Ok(SignalRequest::Logs(LogsRequest { resources }))
        }
        Signal::Traces => {
            let items = array_field(&root, "resourceSpans").map_err(|_| NormalizeError)?;
            let mut resources = Vec::with_capacity(items.len());
            for item in items {
                let Value::Object(resource_spans) = item else {
                    return Err(NormalizeError);
                };
                let resource = decode_resource(
                    resource_spans.get("resource").and_then(Value::as_object),
                    limits,
                )
                .map_err(|_| NormalizeError)?;
                let scopes_items =
                    array_field(resource_spans, "scopeSpans").map_err(|_| NormalizeError)?;
                let mut scopes = Vec::with_capacity(scopes_items.len());
                for scope_item in scopes_items {
                    let Value::Object(scope_spans) = scope_item else {
                        return Err(NormalizeError);
                    };
                    let profile_key =
                        decode_scope(scope_spans.get("scope").and_then(Value::as_object), limits)
                            .map_err(|_| NormalizeError)?;
                    let spans_items =
                        array_field(scope_spans, "spans").map_err(|_| NormalizeError)?;
                    let mut spans = Vec::with_capacity(spans_items.len());
                    for span in spans_items {
                        let Value::Object(span_obj) = span else {
                            return Err(NormalizeError);
                        };
                        spans.push(match decode_span(span_obj, limits) {
                            Ok(span) => Ok(span),
                            Err(PErr::Request) => return Err(NormalizeError),
                            Err(PErr::Permanent) => Err(PermanentReject::Record),
                        });
                    }
                    scopes.push(TracesScope { spans, profile_key });
                }
                resources.push(TracesResource { resource, scopes });
            }
            Ok(SignalRequest::Traces(TracesRequest { resources }))
        }
        Signal::Metrics => {
            let items = array_field(&root, "resourceMetrics").map_err(|_| NormalizeError)?;
            let mut resources = Vec::with_capacity(items.len());
            for item in items {
                let Value::Object(resource_metrics) = item else {
                    return Err(NormalizeError);
                };
                let resource = decode_resource(
                    resource_metrics.get("resource").and_then(Value::as_object),
                    limits,
                )
                .map_err(|_| NormalizeError)?;
                let scopes_items =
                    array_field(resource_metrics, "scopeMetrics").map_err(|_| NormalizeError)?;
                let mut scopes = Vec::with_capacity(scopes_items.len());
                for scope_item in scopes_items {
                    let Value::Object(scope_metrics) = scope_item else {
                        return Err(NormalizeError);
                    };
                    let profile_key = decode_scope(
                        scope_metrics.get("scope").and_then(Value::as_object),
                        limits,
                    )
                    .map_err(|_| NormalizeError)?;
                    let metrics_items =
                        array_field(scope_metrics, "metrics").map_err(|_| NormalizeError)?;
                    let mut metrics = Vec::with_capacity(metrics_items.len());
                    for metric in metrics_items {
                        let Value::Object(metric_obj) = metric else {
                            return Err(NormalizeError);
                        };
                        metrics
                            .push(decode_metric(metric_obj, limits).map_err(|_| NormalizeError)?);
                    }
                    scopes.push(MetricsScope {
                        metrics,
                        profile_key,
                    });
                }
                resources.push(MetricsResource { resource, scopes });
            }
            Ok(SignalRequest::Metrics(MetricsRequest { resources }))
        }
    }
}
