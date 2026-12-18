//! Protobuf OTLP decoder into the shared wire-independent model.

use prost::Message;

use super::generated::opentelemetry::proto::collector::logs::v1::ExportLogsServiceRequest;
use super::generated::opentelemetry::proto::collector::metrics::v1::ExportMetricsServiceRequest;
use super::generated::opentelemetry::proto::collector::trace::v1::ExportTraceServiceRequest;
use super::generated::opentelemetry::proto::common::v1::{any_value, AnyValue, KeyValue};
use super::generated::opentelemetry::proto::metrics::v1::{
    metric, number_data_point, Metric as ProtoMetric,
};
use super::model::*;

fn convert_value(
    value: Option<&AnyValue>,
    limits: &Limits,
    depth: usize,
) -> Result<AttrValue, NormalizeError> {
    let Some(value) = value else {
        return Ok(AttrValue::Drop);
    };
    let Some(inner) = &value.value else {
        return Ok(AttrValue::Drop);
    };
    if depth > limits.max_depth {
        return Err(NormalizeError);
    }
    match inner {
        any_value::Value::StringValue(text) => {
            check_string(text, limits)?;
            Ok(AttrValue::Str(text.clone()))
        }
        any_value::Value::BoolValue(flag) => Ok(AttrValue::Bool(*flag)),
        any_value::Value::IntValue(number) => Ok(AttrValue::Int(*number)),
        any_value::Value::DoubleValue(number) => Ok(AttrValue::Double(*number)),
        any_value::Value::ArrayValue(array) => {
            for item in &array.values {
                let _ = convert_value(Some(item), limits, depth + 1)?;
            }
            Ok(AttrValue::Drop)
        }
        any_value::Value::KvlistValue(list) => {
            for item in &list.values {
                if item.key.len() > limits.max_string_bytes {
                    return Err(NormalizeError);
                }
                let _ = convert_value(item.value.as_ref(), limits, depth + 1)?;
            }
            Ok(AttrValue::Drop)
        }
        any_value::Value::BytesValue(_) => Ok(AttrValue::Drop),
        _ => Ok(AttrValue::Drop),
    }
}

fn convert_attrs(attrs: &[KeyValue], limits: &Limits) -> Result<Vec<Attr>, NormalizeError> {
    let mut out = Vec::with_capacity(attrs.len());
    for item in attrs {
        if item.key.len() > limits.max_string_bytes {
            return Err(NormalizeError);
        }
        out.push(Attr {
            key: item.key.clone(),
            value: convert_value(item.value.as_ref(), limits, 1)?,
        });
    }
    Ok(out)
}

fn opt_bytes(bytes: &[u8]) -> Option<Vec<u8>> {
    if bytes.is_empty() {
        None
    } else {
        Some(bytes.to_vec())
    }
}

pub fn decode_logs(bytes: &[u8], limits: &Limits) -> Result<LogsRequest, NormalizeError> {
    let request = ExportLogsServiceRequest::decode(bytes).map_err(|_| NormalizeError)?;
    let mut resources = Vec::with_capacity(request.resource_logs.len());
    for resource_logs in request.resource_logs {
        let resource = match resource_logs.resource {
            Some(resource) => Some(Resource {
                attributes: convert_attrs(&resource.attributes, limits)?,
            }),
            None => None,
        };
        let mut scopes = Vec::with_capacity(resource_logs.scope_logs.len());
        for scope_logs in resource_logs.scope_logs {
            let mut profile_key = false;
            if let Some(scope) = scope_logs.scope {
                if scope.name.len() > limits.max_string_bytes
                    || scope.version.len() > limits.max_string_bytes
                {
                    return Err(NormalizeError);
                }
                profile_key = convert_attrs(&scope.attributes, limits)?
                    .iter()
                    .any(|attr| crate::profile::is_exclusive_key(&attr.key));
            }
            let mut records = Vec::with_capacity(scope_logs.log_records.len());
            for record in scope_logs.log_records {
                if record.event_name.len() > limits.max_string_bytes
                    || record.severity_text.len() > limits.max_string_bytes
                {
                    return Err(NormalizeError);
                }
                let attributes = convert_attrs(&record.attributes, limits)?;
                records.push(Ok(LogRecord {
                    time_unix_nano: record.time_unix_nano,
                    observed_time_unix_nano: record.observed_time_unix_nano,
                    severity_number: record.severity_number,
                    event_name: record.event_name,
                    attributes,
                    trace_id: opt_bytes(&record.trace_id),
                    span_id: opt_bytes(&record.span_id),
                }));
            }
            scopes.push(LogsScope {
                records,
                profile_key,
            });
        }
        resources.push(LogsResource { resource, scopes });
    }
    Ok(LogsRequest { resources })
}

pub fn decode_traces(bytes: &[u8], limits: &Limits) -> Result<TracesRequest, NormalizeError> {
    let request = ExportTraceServiceRequest::decode(bytes).map_err(|_| NormalizeError)?;
    let mut resources = Vec::with_capacity(request.resource_spans.len());
    for resource_spans in request.resource_spans {
        let resource = match resource_spans.resource {
            Some(resource) => Some(Resource {
                attributes: convert_attrs(&resource.attributes, limits)?,
            }),
            None => None,
        };
        let mut scopes = Vec::with_capacity(resource_spans.scope_spans.len());
        for scope_spans in resource_spans.scope_spans {
            let mut profile_key = false;
            if let Some(scope) = scope_spans.scope {
                if scope.name.len() > limits.max_string_bytes
                    || scope.version.len() > limits.max_string_bytes
                {
                    return Err(NormalizeError);
                }
                profile_key = convert_attrs(&scope.attributes, limits)?
                    .iter()
                    .any(|attr| crate::profile::is_exclusive_key(&attr.key));
            }
            let mut spans = Vec::with_capacity(scope_spans.spans.len());
            for span in scope_spans.spans {
                if span.name.len() > limits.max_string_bytes {
                    return Err(NormalizeError);
                }
                let attributes = convert_attrs(&span.attributes, limits)?;
                let mut links = Vec::with_capacity(span.links.len());
                for link in span.links {
                    links.push(SpanLink {
                        trace_id: opt_bytes(&link.trace_id),
                        span_id: opt_bytes(&link.span_id),
                    });
                }
                let status_code = span.status.map(|status| status.code).unwrap_or(0);
                spans.push(Ok(SpanRecord {
                    trace_id: opt_bytes(&span.trace_id),
                    span_id: opt_bytes(&span.span_id),
                    parent_span_id: opt_bytes(&span.parent_span_id),
                    name: span.name,
                    start_time_unix_nano: span.start_time_unix_nano,
                    end_time_unix_nano: span.end_time_unix_nano,
                    status_code,
                    attributes,
                    links,
                }));
            }
            scopes.push(TracesScope { spans, profile_key });
        }
        resources.push(TracesResource { resource, scopes });
    }
    Ok(TracesRequest { resources })
}

fn convert_number_point(
    point: &super::generated::opentelemetry::proto::metrics::v1::NumberDataPoint,
    limits: &Limits,
) -> Result<NumberPoint, NormalizeError> {
    let attributes = convert_attrs(&point.attributes, limits)?;
    let value = match &point.value {
        Some(number_data_point::Value::AsInt(number)) => PointValue::Int(*number),
        Some(number_data_point::Value::AsDouble(number)) => PointValue::Double(*number),
        None => {
            return Ok(NumberPoint {
                attributes,
                start_time_unix_nano: point.start_time_unix_nano,
                time_unix_nano: point.time_unix_nano,
                flags: point.flags,
                value: PointValue::Double(f64::NAN),
            })
        }
    };
    Ok(NumberPoint {
        attributes,
        start_time_unix_nano: point.start_time_unix_nano,
        time_unix_nano: point.time_unix_nano,
        flags: point.flags,
        value,
    })
}

pub fn decode_metrics(bytes: &[u8], limits: &Limits) -> Result<MetricsRequest, NormalizeError> {
    let request = ExportMetricsServiceRequest::decode(bytes).map_err(|_| NormalizeError)?;
    let mut resources = Vec::with_capacity(request.resource_metrics.len());
    for resource_metrics in request.resource_metrics {
        let resource = match resource_metrics.resource {
            Some(resource) => Some(Resource {
                attributes: convert_attrs(&resource.attributes, limits)?,
            }),
            None => None,
        };
        let mut scopes = Vec::with_capacity(resource_metrics.scope_metrics.len());
        for scope_metrics in resource_metrics.scope_metrics {
            let mut profile_key = false;
            if let Some(scope) = scope_metrics.scope {
                if scope.name.len() > limits.max_string_bytes
                    || scope.version.len() > limits.max_string_bytes
                {
                    return Err(NormalizeError);
                }
                profile_key = convert_attrs(&scope.attributes, limits)?
                    .iter()
                    .any(|attr| crate::profile::is_exclusive_key(&attr.key));
            }
            let mut metrics = Vec::with_capacity(scope_metrics.metrics.len());
            for metric in scope_metrics.metrics {
                if metric.name.len() > limits.max_string_bytes
                    || metric.unit.len() > limits.max_string_bytes
                {
                    return Err(NormalizeError);
                }
                let data = match metric.data {
                    Some(metric::Data::Gauge(gauge)) => {
                        let mut points = Vec::with_capacity(gauge.data_points.len());
                        for point in gauge.data_points {
                            if !point.exemplars.is_empty() {
                                points.push(Err(PermanentReject::Record));
                                continue;
                            }
                            let point = convert_number_point(&point, limits)?;
                            points.push(Ok(point));
                        }
                        MetricData::Gauge { points }
                    }
                    Some(metric::Data::Sum(sum)) => {
                        let mut points = Vec::with_capacity(sum.data_points.len());
                        for point in sum.data_points {
                            if !point.exemplars.is_empty() {
                                points.push(Err(PermanentReject::Record));
                                continue;
                            }
                            let point = convert_number_point(&point, limits)?;
                            points.push(Ok(point));
                        }
                        MetricData::Sum {
                            points,
                            temporality: sum.aggregation_temporality,
                            is_monotonic: sum.is_monotonic,
                        }
                    }
                    Some(metric::Data::Histogram(histogram)) => MetricData::Unsupported {
                        point_count: histogram.data_points.len(),
                    },
                    Some(metric::Data::ExponentialHistogram(histogram)) => {
                        MetricData::Unsupported {
                            point_count: histogram.data_points.len(),
                        }
                    }
                    Some(metric::Data::Summary(summary)) => MetricData::Unsupported {
                        point_count: summary.data_points.len(),
                    },
                    None => MetricData::Unsupported { point_count: 0 },
                };
                metrics.push(Metric {
                    name: metric.name,
                    unit: metric.unit,
                    data,
                });
            }
            scopes.push(MetricsScope {
                metrics,
                profile_key,
            });
        }
        resources.push(MetricsResource { resource, scopes });
    }
    Ok(MetricsRequest { resources })
}

// Silence unused import warning while keeping generated type path visible for readers.
#[allow(dead_code)]
fn _proto_metric_type_hint(_: &ProtoMetric) {}

pub fn decode(
    signal: Signal,
    bytes: &[u8],
    limits: &Limits,
) -> Result<SignalRequest, NormalizeError> {
    match signal {
        Signal::Logs => decode_logs(bytes, limits).map(SignalRequest::Logs),
        Signal::Traces => decode_traces(bytes, limits).map(SignalRequest::Traces),
        Signal::Metrics => decode_metrics(bytes, limits).map(SignalRequest::Metrics),
    }
}
