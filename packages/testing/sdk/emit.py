# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "opentelemetry-sdk==1.45.2",
#   "opentelemetry-exporter-otlp-proto-http==1.45.2",
#   "opentelemetry-util-genai==1.3b0",
# ]
# ///
"""Emits one agent run with the official Python SDK and GenAI utilities, over OTLP/HTTP protobuf.

The endpoint, headers, resource and content capture mode come from the standard OTEL_* environment variables.
"""

from opentelemetry._logs import LogRecord
from opentelemetry.exporter.otlp.proto.http._log_exporter import OTLPLogExporter
from opentelemetry.exporter.otlp.proto.http.metric_exporter import OTLPMetricExporter
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk._logs import LoggerProvider
from opentelemetry.sdk._logs.export import BatchLogRecordProcessor
from opentelemetry.sdk.metrics import MeterProvider
from opentelemetry.sdk.metrics.export import PeriodicExportingMetricReader
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from opentelemetry.trace import set_span_in_context
from opentelemetry.util.genai.handler import TelemetryHandler
from opentelemetry.util.genai.types import InputMessage, OutputMessage, Text

traces = TracerProvider()
traces.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
metrics = MeterProvider(metric_readers=[PeriodicExportingMetricReader(OTLPMetricExporter())])
logs = LoggerProvider()
logs.add_log_record_processor(BatchLogRecordProcessor(OTLPLogExporter()))
handler = TelemetryHandler(tracer_provider=traces, meter_provider=metrics, logger_provider=logs)

with handler.invoke_remote_agent("anthropic", agent_name="planner", conversation_id="sdk#python"):
    with handler.inference("anthropic", request_model="claude-opus-5-5") as chat:
        chat.input_messages = [InputMessage(role="user", parts=[Text(content="Plan the migration.")])]
        chat.output_messages = [
            OutputMessage(role="assistant", parts=[Text(content="Add the column first.")], finish_reason="stop")
        ]
        chat.input_tokens = 1200
        chat.output_tokens = 300
        chat.response_id = "msg_python_1"
        chat_span = chat.span
    with handler.tool("bash", tool_call_id="call_1"):
        pass

logger = logs.get_logger("sdk.conformance")
logger.emit(LogRecord(severity_text="INFO", body="plan ready", context=set_span_in_context(chat_span)))
# util-genai has no evaluation helper: the standard event is emitted with the logs API.
logger.emit(
    LogRecord(
        event_name="gen_ai.evaluation.result",
        attributes={"gen_ai.evaluation.name": "correctness", "gen_ai.evaluation.score.value": 0.9},
        context=set_span_in_context(chat_span),
    )
)

for provider in (traces, metrics, logs):
    provider.shutdown()
