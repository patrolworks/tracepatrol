#!/usr/bin/env bash
# Thin local opt-in flow wrapper: emits start/end trace/1 flow events via `tracepatrol emit`,
# sanitizes child OTLP/content overrides, never reads or exports the token, and preserves the
# caller command exit code. No proxy, no global config writes, no credential/home copy.
set -u

usage() {
    echo '{"error":{"code":"usage","message":"usage error"}}' >&2
    exit 2
}

state_dir=""
url=""
project=""
repository=""
harness=""
actor="agent"
profile="generic"
step=""
card=""
issue=""
pr=""
run_id=""
outcome="ok"
event_only=0
harness_set=0
profile_set=0
allow_pairs=()
command=()

while [ $# -gt 0 ]; do
    case "$1" in
        --state-dir) [ $# -ge 2 ] || usage; state_dir="$2"; shift 2 ;;
        --url) [ $# -ge 2 ] || usage; url="$2"; shift 2 ;;
        --project) [ $# -ge 2 ] || usage; project="$2"; shift 2 ;;
        --repository) [ $# -ge 2 ] || usage; repository="$2"; shift 2 ;;
        --allow-pair) [ $# -ge 2 ] || usage; allow_pairs+=("$2"); shift 2 ;;
        --harness) [ $# -ge 2 ] || usage; [ "$harness_set" -eq 0 ] || usage; harness="$2"; harness_set=1; shift 2 ;;
        --actor) [ $# -ge 2 ] || usage; actor="$2"; shift 2 ;;
        --profile) [ $# -ge 2 ] || usage; [ "$profile_set" -eq 0 ] || usage; profile="$2"; profile_set=1; shift 2 ;;
        --step) [ $# -ge 2 ] || usage; step="$2"; shift 2 ;;
        --card) [ $# -ge 2 ] || usage; card="$2"; shift 2 ;;
        --issue) [ $# -ge 2 ] || usage; issue="$2"; shift 2 ;;
        --pr) [ $# -ge 2 ] || usage; pr="$2"; shift 2 ;;
        --run-id) [ $# -ge 2 ] || usage; run_id="$2"; shift 2 ;;
        --outcome) [ $# -ge 2 ] || usage; outcome="$2"; shift 2 ;;
        --event-only) event_only=1; shift ;;
        --) shift; command=("$@"); break ;;
        *) usage ;;
    esac
done

[ -n "$state_dir" ] && [ -n "$url" ] && [ -n "$project" ] && [ -n "$repository" ] || usage
[ -n "$harness" ] && [ -n "$step" ] || usage
[ ${#allow_pairs[@]} -gt 0 ] || usage
if [ "$event_only" -eq 0 ] && [ ${#command[@]} -eq 0 ]; then
    usage
fi

generate_run_id() {
    od -An -N16 -tx1 /dev/urandom | tr -d ' \n'
}

# Precedence: valid --run-id > valid inherited TRACEPATROL_RUN_ID > fresh CSPRNG.
caller_run_id="$run_id"
if [[ "$caller_run_id" =~ ^[0-9a-f]{32}$ ]]; then
    run_id="$caller_run_id"
elif [[ "${TRACEPATROL_RUN_ID:-}" =~ ^[0-9a-f]{32}$ ]]; then
    run_id="${TRACEPATROL_RUN_ID}"
else
    run_id="$(generate_run_id)"
fi

emit_flow() {
    local event_outcome="$1"
    local bin="${TRACEPATROL_BIN:-tracepatrol}"
    local args=(emit --state-dir "$state_dir" --url "$url" --project "$project" --repository "$repository"
        --harness "$harness" --actor "$actor" --outcome "$event_outcome" --step "$step" --run-id "$run_id")
    local pair
    for pair in "${allow_pairs[@]}"; do
        args+=(--allow-pair "$pair")
    done
    [ -n "$card" ] && args+=(--card "$card")
    [ -n "$issue" ] && args+=(--issue "$issue")
    [ -n "$pr" ] && args+=(--pr "$pr")
    local event
    event="$(printf '{"schema":"trace/1","kind":"log","event_time":%s000000000}' "$(date +%s)")"
    printf '%s\n' "$event" | env -u TRACEPATROL_TOKEN "$bin" "${args[@]}" >/dev/null 2>/dev/null || true
}

if [ "$event_only" -eq 1 ]; then
    emit_flow "$outcome"
    exit 0
fi

emit_flow "unknown"
clean_env=(
    -u TRACEPATROL_TOKEN
    -u OTEL_EXPORTER_OTLP_HEADERS
    -u OTEL_EXPORTER_OTLP_LOGS_HEADERS
    -u OTEL_EXPORTER_OTLP_METRICS_HEADERS
    -u OTEL_EXPORTER_OTLP_TRACES_HEADERS
    -u OTEL_EXPORTER_OTLP_ENDPOINT
    -u OTEL_EXPORTER_OTLP_LOGS_ENDPOINT
    -u OTEL_EXPORTER_OTLP_METRICS_ENDPOINT
    -u OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
    -u OTEL_EXPORTER_OTLP_PROTOCOL
    -u OTEL_EXPORTER_OTLP_LOGS_PROTOCOL
    -u OTEL_EXPORTER_OTLP_METRICS_PROTOCOL
    -u OTEL_EXPORTER_OTLP_TRACES_PROTOCOL
    -u OTEL_EXPORTER_OTLP_PROXY
    -u OTEL_EXPORTER_OTLP_LOGS_PROXY
    -u OTEL_EXPORTER_OTLP_METRICS_PROXY
    -u OTEL_EXPORTER_OTLP_TRACES_PROXY
    -u OTEL_LOGS_EXPORTER
    -u OTEL_METRICS_EXPORTER
    -u OTEL_TRACES_EXPORTER
    "TRACEPATROL_RUN_ID=$run_id"
    "OTEL_LOG_USER_PROMPTS=0"
    "OTEL_LOG_TOOL_DETAILS=0"
    "OTEL_LOG_TOOL_CONTENT=0"
)
case "$profile" in
    claude) clean_env+=("CLAUDE_CODE_ENABLE_TELEMETRY=0") ;;
    grok) clean_env+=("GROK_EXTERNAL_OTEL=0") ;;
esac

child_pid=""
received_signal=""
forward_signal() {
    local signal_name="$1"
    received_signal="$signal_name"
    if [ -n "$child_pid" ] && kill -0 "$child_pid" 2>/dev/null; then
        kill -s "$signal_name" "$child_pid" 2>/dev/null || true
    fi
}
trap 'forward_signal TERM' TERM
trap 'forward_signal INT' INT
trap 'forward_signal HUP' HUP

# Non-interactive bash puts asynchronous children in SIG_IGN for INT/QUIT.
# Restore default dispositions in the child before exec (Perl is base OS tooling,
# no new Rust dependencies); then the wrapper trap can forward TERM/INT/HUP, wait,
# emit error end and re-raise INT for rc -2.
command -v perl >/dev/null 2>&1 || usage
env_shim=(perl -e 'for my $s (qw(INT QUIT TERM HUP)) { $SIG{$s} = "DEFAULT"; } exec @ARGV or exit 127;' --)
env "${clean_env[@]}" "${env_shim[@]}" "${command[@]}" <&0 &
child_pid=$!
child_status=0
while true; do
    wait "$child_pid"
    wait_status=$?
    if kill -0 "$child_pid" 2>/dev/null; then
        continue
    fi
    child_status=$wait_status
    break
done
if [ "$child_status" -eq 0 ]; then
    emit_flow "ok"
else
    emit_flow "error"
fi
if [ "$received_signal" = "INT" ]; then
    trap - INT QUIT TERM HUP
    # exec a tiny perl process that re-raises SIGINT on the wrapper PID so the shell exits
    # deterministically by signal 2 (rc -2) rather than a timing-dependent 130 fallback.
    exec perl -e '$SIG{INT} = "DEFAULT"; kill 2, $$; exit 130;'
fi
exit "$child_status"
