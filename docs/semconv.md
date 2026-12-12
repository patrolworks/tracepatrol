# OpenTelemetry GenAI conformance

<!-- Generated from packages/testing/semconv/matrix.ts by `bun run semconv:doc`. Do not edit by hand. -->

Pinned to `https://github.com/open-telemetry/semantic-conventions-genai` at commit `81b5d438519f868a186bff088d9de24aefdb2f6b` (2026-11-25). Status: Development (no schemaUrl published yet).

Support: **reads** = parsed into a typed field; **preserves** = kept in the stored attributes; **moved** = taken
off the span into a log or a memory record; **stripped** = never stored; **out** = not kept. Everything but
**out** is probed by `packages/testing/semconv/semconv.test.ts`.

## Resource

| Name                          | Level       | Support | Note                                |
| ----------------------------- | ----------- | ------- | ----------------------------------- |
| `service.name`                | recommended | reads   |                                     |
| `service.namespace`           | required    | reads   | the scope; required by this gateway |
| `deployment.environment.name` | recommended | reads   |                                     |
| `(other resource attributes)` | field       | reads   |                                     |

## Span

| Name                                            | Level       | Support   | Note                                                              |
| ----------------------------------------------- | ----------- | --------- | ----------------------------------------------------------------- |
| `span.kind`                                     | field       | reads     |                                                                   |
| `span.status.message`                           | field       | reads     |                                                                   |
| `span.links`                                    | field       | out       | not stored                                                        |
| `instrumentation scope`                         | field       | out       | not stored for spans                                              |
| `schemaUrl`                                     | field       | out       | not stored                                                        |
| `gen_ai.operation.name`                         | required    | reads     |                                                                   |
| `gen_ai.provider.name`                          | required    | reads     |                                                                   |
| `gen_ai.conversation.id`                        | conditional | reads     |                                                                   |
| `session.id`                                    | recommended | reads     | after gen_ai.conversation.id; without either, the traceId         |
| `gen_ai.request.model`                          | conditional | reads     |                                                                   |
| `gen_ai.response.model`                         | recommended | reads     |                                                                   |
| `gen_ai.response.id`                            | recommended | preserves |                                                                   |
| `gen_ai.response.finish_reasons`                | recommended | reads     |                                                                   |
| `gen_ai.usage.input_tokens`                     | recommended | reads     |                                                                   |
| `gen_ai.usage.output_tokens`                    | recommended | reads     |                                                                   |
| `gen_ai.usage.cache_read.input_tokens`          | recommended | reads     |                                                                   |
| `gen_ai.usage.cache_write.input_tokens`         | recommended | reads     |                                                                   |
| `gen_ai.usage.reasoning.output_tokens`          | recommended | reads     |                                                                   |
| `tracepatrol.usage.cache_write.1h_input_tokens` | extension   | reads     | the part of cache_write kept for an hour                          |
| `tracepatrol.usage.cost`                        | extension   | reads     | what the producer says it paid; the gateway computes its own cost |
| `gen_ai.usage.text.input_tokens`                | recommended | preserves | as every other gen_ai.usage.* by modality                         |
| `gen_ai.agent.name`                             | conditional | reads     |                                                                   |
| `gen_ai.agent.id`                               | conditional | preserves |                                                                   |
| `gen_ai.agent.version`                          | conditional | preserves |                                                                   |
| `gen_ai.agent.description`                      | conditional | preserves |                                                                   |
| `gen_ai.tool.name`                              | required    | preserves | on execute_tool spans                                             |
| `gen_ai.tool.call.id`                           | recommended | preserves |                                                                   |
| `gen_ai.tool.type`                              | recommended | preserves |                                                                   |
| `server.address`                                | recommended | preserves |                                                                   |
| `error.type`                                    | conditional | reads     |                                                                   |
| `gen_ai.input.messages`                         | opt-in      | moved     | into one inference-detail log; never on the stored span           |
| `gen_ai.output.messages`                        | opt-in      | moved     | into one inference-detail log; never on the stored span           |
| `gen_ai.system_instructions`                    | opt-in      | moved     | into one inference-detail log; never on the stored span           |

## Memory span (`create_memory` / `update_memory` / `upsert_memory`)

| Name                         | Level       | Support   | Note                                  |
| ---------------------------- | ----------- | --------- | ------------------------------------- |
| `gen_ai.memory.records`      | opt-in      | moved     | each record becomes a memory document |
| `gen_ai.memory.store.id`     | conditional | reads     | must equal the scope                  |
| `gen_ai.memory.record.count` | recommended | preserves |                                       |
| `gen_ai.memory.record.id`    | conditional | preserves |                                       |
| `gen_ai.memory.query.text`   | opt-in      | stripped  |                                       |

## Event `gen_ai.client.inference.operation.details`

| Name                         | Level       | Support   | Note                                       |
| ---------------------------- | ----------- | --------- | ------------------------------------------ |
| `gen_ai.input.messages`      | recommended | preserves | an inference event is a log like any other |
| `gen_ai.output.messages`     | recommended | preserves | an inference event is a log like any other |
| `gen_ai.system_instructions` | recommended | preserves | an inference event is a log like any other |
| `gen_ai.operation.name`      | recommended | preserves | an inference event is a log like any other |
| `gen_ai.provider.name`       | recommended | preserves | an inference event is a log like any other |
| `gen_ai.request.model`       | recommended | preserves | an inference event is a log like any other |
| `gen_ai.response.model`      | recommended | preserves | an inference event is a log like any other |
| `gen_ai.response.id`         | recommended | preserves | an inference event is a log like any other |
| `gen_ai.agent.name`          | recommended | preserves | an inference event is a log like any other |
| `gen_ai.usage.input_tokens`  | recommended | preserves | an inference event is a log like any other |
| `gen_ai.conversation.id`     | conditional | reads     |                                            |

## Event `gen_ai.evaluation.result`

| Name                            | Level       | Support | Note                                                                        |
| ------------------------------- | ----------- | ------- | --------------------------------------------------------------------------- |
| `gen_ai.evaluation.name`        | required    | reads   |                                                                             |
| `gen_ai.evaluation.score.value` | conditional | reads   |                                                                             |
| `gen_ai.evaluation.score.label` | conditional | reads   |                                                                             |
| `gen_ai.evaluation.explanation` | recommended | reads   |                                                                             |
| `gen_ai.response.id`            | recommended | reads   |                                                                             |
| `gen_ai.conversation.id`        | conditional | reads   |                                                                             |
| `error.type`                    | conditional | out     | an evaluation keeps no attributes; one without a score or label is rejected |

## Other logs

| Name                       | Level | Support   | Note                |
| -------------------------- | ----- | --------- | ------------------- |
| `LogRecord.body`           | field | reads     |                     |
| `LogRecord.severityText`   | field | reads     |                     |
| `LogRecord.severityNumber` | field | reads     |                     |
| `LogRecord.eventName`      | field | reads     |                     |
| `probe.attribute`          | field | preserves | every log attribute |

## Metrics

| Name                                                     | Level       | Support | Note                  |
| -------------------------------------------------------- | ----------- | ------- | --------------------- |
| `gen_ai.client.inference.duration`                       | recommended | reads   | points stored as sent |
| `gen_ai.client.inference.time_to_first_chunk`            | recommended | reads   | points stored as sent |
| `gen_ai.client.inference.time_per_output_chunk`          | recommended | reads   | points stored as sent |
| `gen_ai.client.inference.usage.input_tokens`             | recommended | reads   | points stored as sent |
| `gen_ai.client.inference.usage.output_tokens`            | recommended | reads   | points stored as sent |
| `gen_ai.client.inference.usage.cache_read.input_tokens`  | recommended | reads   | points stored as sent |
| `gen_ai.client.inference.usage.cache_write.input_tokens` | recommended | reads   | points stored as sent |
| `gen_ai.client.inference.usage.reasoning.output_tokens`  | recommended | reads   | points stored as sent |
| `gen_ai.client.inference.operation.input_tokens`         | recommended | reads   | points stored as sent |
| `gen_ai.client.inference.operation.output_tokens`        | recommended | reads   | points stored as sent |
| `gen_ai.client.invoke_agent.duration`                    | recommended | reads   | points stored as sent |
| `gen_ai.invoke_agent.duration`                           | recommended | reads   | points stored as sent |
| `gen_ai.invoke_agent.inference_calls`                    | recommended | reads   | points stored as sent |
| `gen_ai.invoke_agent.tool_calls`                         | recommended | reads   | points stored as sent |
| `gen_ai.execute_tool.duration`                           | recommended | reads   | points stored as sent |
| `gen_ai.client.operation.duration`                       | recommended | reads   | points stored as sent |
| `gen_ai.server.request.duration`                         | recommended | reads   | points stored as sent |
| `gen_ai.server.time_to_first_token`                      | recommended | reads   | points stored as sent |
| `gen_ai.server.time_per_output_token`                    | recommended | reads   | points stored as sent |
