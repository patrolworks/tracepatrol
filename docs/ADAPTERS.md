# Local adapters, wrappers and synthetic fixtures (R6.2.2)

Opt-in local adapters only: **no token-injecting proxy**, no third-party plugin, no global
config/LaunchAgent/cron writes, no credential/home copy, no paid model calls. Default mechanism
is a thin local wrapper that emits flow events through `tracepatrol emit` (token read only by
emit from the 0600 `auth.token` file; never in argv/env/log/transcript). R6.2.3 pilot live
validation is separate and requires PM `ok`; repository fixtures are **synthetic only** (no
captured payload/PII; synthetic PII sentinels are used only to prove drop behavior).

## Matrix (detected installed versions at card time; no live capture in repo)

| Harness | Detected version (build host evidence) | Mechanism (default) | Native OTLP real | Synthetic evidence | Content/PII flags | Limitations / notes |
|---|---|---|---|---|---|---|
| Claude Code (`claude-code`) | `2.1.348 (Claude Code)` | wrapper default; `claude-otel-headers.sh` experimental helper (not enabled by default) | **N/A** (not live-validated; helper isolation not proven on installed version) | `tests/fixtures/adapters/claude_logs.json`, `claude_metrics.json` | `OTEL_LOG_USER_PROMPTS=0`, `OTEL_LOG_TOOL_DETAILS=0`, `OTEL_LOG_TOOL_CONTENT=0` | Helper reads 0600 token directly but same-UID processes can read it; enable only if version proves isolation. Metrics `claude_code.*` exact `allowed_names`, `model`/`type` map, unknown native token type drops, cumulative/retry not summed. Card/pr native only resource attrs at start. |
| Codex CLI (`codex`) | `codex-cli 0.179.0` | wrapper-only / **N/A native** | **N/A** | `tests/fixtures/adapters/flow_codex.json` | template: `log_guardian_assessments=false`, `log_user_prompt=false`, `tool_result.max_bytes=0` | No `auth.json`/credentials/home copy; clear per-signal endpoint/protocol/header/proxy overrides; HTTP loopback only if native ever validated; never gRPC/statsig/console. |
| Grok CLI (`grok`) | `grok 1.0.112` | wrapper-only / **N/A native** (optional template only if validated) | **N/A** | `tests/fixtures/adapters/flow_grok.json` | `OTEL_LOG_USER_PROMPTS=0`, `OTEL_LOG_TOOL_DETAILS=0`, `OTEL_LOG_TOOL_CONTENT=0` | Template `GROK_EXTERNAL_OTEL=1` + OTLP logs/metrics over HTTP `http/protobuf` loopback; no raw `grok trace`/transcript capture/commit; no gRPC/statsig/console. |
| OpenCode (`opencode`) | `opencode v2.2.7` | wrapper local first | **N/A** | `tests/fixtures/adapters/flow_opencode.json` | content flags off | Local hooks/plugin only with explicit PM `ok`; no third-party global plugin. |
| Agy (`agy`) | `1.6.0` | wrapper local first | **N/A** | `tests/fixtures/adapters/flow_agy.json` | content flags off | Local hooks/plugin only with explicit PM `ok`; no third-party global plugin. |
| hc/wrappers (`hc`) | `hc 0.1.23` | `scripts/adapters/hc-flow.sh` via `tracepatrol emit` | **N/A** | `tests/fixtures/adapters/flow_hc.json` | content flags off | Works for dispatch/card/pr/review/ci/build/test/merge/teardown/watchdog; project/repository + allowed_pairs; harness/actor/outcome + correlation attrs; timeout/retry/skip never changes caller exit code. |

`N/A` means no proof of native export/context propagation on the installed version; fallback is
the wrapper. R6.2.3 pilot may promote a matrix cell to real only with explicit PM `ok` and
recorded version evidence; real payloads are never committed.

## Wrapper usage

```sh
# Generic flow wrapper (reads token ONLY via tracepatrol emit from state-dir/auth.token 0600):
scripts/adapters/flow-wrapper.sh \
  --state-dir state --url http://127.0.0.1:4319/v1/trace \
  --project patrolworks --repository tracepatrol --allow-pair patrolworks:tracepatrol \
  --harness hc --actor agent --step ci --card 7 --run-id 0123456789abcdef0123456789abcdef \
  -- sh -c 'cargo test'

# Harness-specific thin wrappers (same flags; harness/profile pinned):
scripts/adapters/{claude-wrapper,codex-wrapper,grok-wrapper,opencode-wrapper,agy-wrapper}.sh ...
scripts/adapters/hc-flow.sh --event-only --step dispatch --outcome ok ...
```

Each wrapper emits a start event (`outcome=unknown`) and a completion event (`outcome=ok|error`)
with the same public `run_id`, card/issue/pr/step context, sanitizes inherited
`TRACEPATROL_TOKEN`/OTLP header/endpoint/protocol/exporter/proxy overrides, forces content flags
off, propagates public `TRACEPATROL_RUN_ID` to the child and preserves the child exit code.
`run_id` precedence is valid `--run-id` > valid inherited `TRACEPATROL_RUN_ID` > fresh CSPRNG
16 bytes/32 hex per session (`/dev/urandom`); an invalid source falls through to the next. This
keeps nested wrappers/event-only flows on one run (never use raw harness `session_id`). Harness
wrappers pin `--harness`/`--profile`; duplicate caller overrides are rejected as usage errors.
On SIGTERM/SIGINT/SIGHUP the wrapper forwards the signal to the running child, waits for it and
emits completion `outcome=error` (no orphan child); the child runs through a small base-system
Perl exec shim that restores default SIGINT/SIGQUIT/TERM/HUP dispositions (non-interactive bash
otherwise marks async children SIG_IGN for INT/QUIT), and on SIGINT the wrapper re-raises SIGINT
to itself after emitting the end event so Ctrl-C preserves rc -2. Telemetry failures/timeouts/skips never alter
the caller exit code. Wrapper clears OTEL OTLP proxy override variables; it intentionally does
not clear ordinary `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` inherited by the harness (traffic of the
harness itself; token is never given to the child).

## Token, privacy, cleanup and transcript scan

- Pilot token is dedicated to loopback ingest only, lives in `state-dir/auth.token` mode 0600,
  is read directly by `tracepatrol emit` (or the experimental Claude helper) into memory, and is
  rotated/removed during cleanup. Never export it in inherited env, argv, logs, Debug, fixtures
  or transcripts; never put `Authorization`/`OTEL_EXPORTER_OTLP_HEADERS` with a token in templates.
- Raw `auth.json`/credentials/home copies are prohibited; templates are isolated temporary
  snippets (templates under `scripts/adapters/templates/`), never global config writes.
- Content/PII flags stay off (`OTEL_LOG_USER_PROMPTS=0`, `OTEL_LOG_TOOL_DETAILS=0`,
  `OTEL_LOG_TOOL_CONTENT=0`; Codex `log_guardian_assessments=false`, `log_user_prompt=false`,
  `tool_result.max_bytes=0`; Grok optional content flags off). Native PII (`user.email`,
  account/org IDs, `session.id`) is dropped by the allowlist; prompts/body/tool args never persist.
- Exporters, when an installed version is validated against an HTTP loopback endpoint, must be
  per-signal HTTP (`OTEL_*_EXPORTER=otlp`, `OTEL_EXPORTER_OTLP_*_PROTOCOL=http/protobuf`) with
  endpoint explicit non-4318 in the pilot; no gRPC/statsig/console exporters and no raw
  `grok trace`/transcript capture.
- Cleanup: stop serve (own PID only), `tracepatrol token --rotate` or remove `auth.token` from the
  dedicated state dir, remove temporary config/state dirs, verify no residual processes or global
  config changes. Scan local transcripts/logs in-place for the token/canary without echoing or
  copying them; any hit stops the pilot and removes the disposable store.
- Helper limitation (experimental Claude `otelHeadersHelper`): helper is executable by the same
  UID; it only reads `auth.token` 0600 and prints the header JSON, so token secrecy against a
  same-UID agent process is not claimed; enable only after version isolation validation. It
  rejects symlinks/loose mode and restricts token bytes to `[A-Za-z0-9_-]` before JSON
  interpolation (no JSON injection).

## Synthetic fixtures

`tests/fixtures/adapters/matrix.json` maps harness/version to synthetic fixtures:
Claude OTLP logs/metrics (PII sentinels, `model`/`type` mapping, `claude_code.token.usage` exact
allowlist, cumulative points not summed) and flow NDJSON fixtures for Codex/Grok/OpenCode/Agy/hc.
All fixtures are marked `"synthetic": true`, contain only synthetic sentinels (emails end in
`example.invalid`), and are validated by tests and `scripts/ci/check-adapters.sh`; captured
payload/PII is forbidden. Native OTLP card/pr correlation is only possible via start resource
attrs; mid-session changes use public `run_id` plus emitted flow events.
