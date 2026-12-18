#!/usr/bin/env bash
# Static safety checks for local adapters/wrappers/templates and synthetic fixtures.
set -euo pipefail
ROOT="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
cd "$ROOT"

python3 - <<'PY'
import json, pathlib, re, sys

def fail(message):
    print(f"adapters: {message}", file=sys.stderr)
    sys.exit(1)

adapters = pathlib.Path("scripts/adapters")
flow = (adapters / "flow-wrapper.sh").read_text()
if "auth.token" in flow:
    fail("flow-wrapper must not read auth.token")
for line in flow.splitlines():
    if "TRACEPATROL_TOKEN" in line:
        if "-u TRACEPATROL_TOKEN" not in line:
            fail("flow-wrapper must only clear -u TRACEPATROL_TOKEN")
if "emit" not in flow:
    fail("flow-wrapper must use tracepatrol emit")
if "$SIG{$s} = \"DEFAULT\"" not in flow or "perl -e" not in flow:
    fail("flow-wrapper must restore default SIGINT/SIGQUIT in child via perl shim")
for required in [
    "-u OTEL_EXPORTER_OTLP_HEADERS",
    "OTEL_LOG_USER_PROMPTS=0",
    "OTEL_LOG_TOOL_DETAILS=0",
    "OTEL_LOG_TOOL_CONTENT=0",
    "TRACEPATROL_RUN_ID=",
]:
    if required not in flow:
        fail(f"flow-wrapper missing {required}")
for forbidden in ["--proxy", "http_proxy", "auth.json", "settings.json", "config.toml", ".claude/", ".codex/"]:
    if forbidden in flow:
        fail(f"flow-wrapper contains forbidden {forbidden}")

for name in ["claude-wrapper.sh","codex-wrapper.sh","grok-wrapper.sh","opencode-wrapper.sh","agy-wrapper.sh","hc-flow.sh"]:
    path = adapters / name
    if not path.is_file():
        fail(f"missing wrapper {name}")
    text = path.read_text()
    if "flow-wrapper.sh" not in text:
        fail(f"{name} must call flow-wrapper.sh")
    if "auth.token" in text or "TRACEPATROL_TOKEN=" in text:
        fail(f"{name} must not read/export token")

helper = (adapters / "claude-otel-headers.sh").read_text()
for required in ["auth.token", "600", "Authorization"]:
    if required not in helper:
        fail(f"claude-otel-headers missing {required}")
for line in helper.splitlines():
    if line.strip().startswith("#"):
        continue
    if "TRACEPATROL_TOKEN" in line:
        fail("claude-otel-headers must never read TRACEPATROL_TOKEN")
if "--state-dir" not in helper or '"$token"' not in helper:
    fail("claude-otel-headers must read token from state dir file")

templates = adapters / "templates"
claude_env = (templates / "claude.env.example").read_text()
for line in ["OTEL_LOG_USER_PROMPTS=0","OTEL_LOG_TOOL_DETAILS=0","OTEL_LOG_TOOL_CONTENT=0"]:
    if line not in claude_env:
        fail(f"claude env template missing {line}")
codex = (templates / "codex-config.example.toml").read_text()
for line in ["log_guardian_assessments = false","log_user_prompt = false","max_bytes = 0"]:
    if line not in codex:
        fail(f"codex template missing {line}")
grok = (templates / "grok.env.example").read_text()
for line in ["# GROK_EXTERNAL_OTEL=1","# OTEL_LOGS_EXPORTER=otlp","# OTEL_METRICS_EXPORTER=otlp","# OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf","OTEL_LOG_USER_PROMPTS=0","GROK_EXTERNAL_OTEL=0"]:
    if line not in grok:
        fail(f"grok template missing {line}")
for raw_line in grok.splitlines():
    line = raw_line.strip()
    if line and not line.startswith("#") and "GROK_EXTERNAL_OTEL=1" in line:
        fail("grok template native OTLP must stay disabled/commented by default")
for template in templates.iterdir():
    if not template.is_file():
        continue
    for raw_line in template.read_text().splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        for forbidden in ["grpc","statsig","console","Bearer","Authorization","OTEL_EXPORTER_OTLP_HEADERS","auth.json"]:
            if forbidden in line:
                fail(f"template {template.name} contains forbidden active setting {forbidden}")
        for forbidden_path in ["/" + "Users/", "/" + "home/", "/" + "tmp/"]:
            if forbidden_path in line:
                fail(f"template {template.name} contains machine path {forbidden_path}")
    if "add auth" in template.read_text().lower():
        fail(f"template {template.name} mentions credential copy")

manifest = json.loads(pathlib.Path("tests/fixtures/adapters/matrix.json").read_text())
if manifest.get("synthetic") is not True or manifest.get("captured_payload") is not False:
    fail("matrix must be synthetic and captured_payload=false")
entries = manifest.get("entries", [])
expected_harnesses = {"claude-code","codex","grok","opencode","agy","hc"}
seen = set()
docs_path = pathlib.Path("docs/ADAPTERS.md")
docs = docs_path.read_text() if docs_path.is_file() else ""
for entry in entries:
    harness = entry["harness"]
    seen.add(harness)
    mechanism = entry["mechanism"]
    if "proxy" in mechanism.lower():
        fail(f"proxy is forbidden in default adapters ({harness})")
    if "N/A" not in entry.get("native_otlp_real", "") and entry.get("native_otlp_real"):
        fail(f"real native capture cannot be claimed in repository fixtures ({harness})")
    if harness not in docs or entry["version"] not in docs:
        fail(f"docs/ADAPTERS.md missing matrix evidence for {harness} {entry['version']}")
    for fixture_name in entry["fixtures"]:
        path = pathlib.Path("tests/fixtures/adapters") / fixture_name
        if not path.is_file():
            fail(f"missing synthetic fixture {fixture_name}")
        data = json.loads(path.read_text())
        if data.get("synthetic") is not True:
            fail(f"fixture {fixture_name} must be marked synthetic")
        if data.get("harness") != harness:
            fail(f"fixture {fixture_name} harness mismatch")
        if data.get("version") != entry["version"]:
            fail(f"fixture {fixture_name} version mismatch")
        text = json.dumps(data)
        for forbidden in ["Bearer ", "ghp_", "sk-", "AKIA", "-----BEGIN", "password\""]:
            if forbidden in text:
                fail(f"fixture {fixture_name} contains forbidden secret-like literal {forbidden}")
        for email in re.findall(r'[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+', text):
            if not email.endswith("example.invalid"):
                fail(f"fixture {fixture_name} contains non-synthetic email")
if seen != expected_harnesses:
    fail(f"matrix harness set mismatch: {sorted(seen)}")
print("adapters: wrappers/templates/matrix/fixtures ok")
PY
