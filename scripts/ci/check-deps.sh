#!/usr/bin/env bash
set -euo pipefail
ROOT="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
cd "$ROOT"

cargo tree --workspace --locked >/dev/null
python3 - <<'PY'
import json, subprocess, sys
meta = json.loads(subprocess.check_output(["cargo", "metadata", "--format-version", "1", "--locked"]))
root = next(p for p in meta["packages"] if p["name"] == "tracepatrol")
forbidden_exact = {
    "patrol", "tonic", "prost-build", "opentelemetry", "opentelemetry_sdk",
    "opentelemetry-otlp", "native-tls", "rustls", "openssl",
}
for p in meta["packages"]:
    name = p["name"]
    if (
        name in forbidden_exact
        or name.startswith("patrol-")
        or name.startswith("tonic-")
        or name.startswith("opentelemetry")
    ):
        print(f"forbidden dependency: {name} {p['version']}", file=sys.stderr)
        sys.exit(1)
pins = {
    "rusqlite": ("0.44.0", {"bundled"}),
    "serde": ("1.0.228", {"derive"}),
    "serde_json": ("1.0.150", {"float_roundtrip"}),
    "thiserror": ("2.0.21", set()),
    "sha2": ("0.10.9", set()),
    "hex": ("0.4.3", set()),
    "getrandom": ("0.4.4", set()),
    "tokio": ("1.54.2", {"rt-multi-thread", "net", "signal", "macros", "time", "io-util", "sync"}),
    "hyper": ("1.13.1", {"http1", "server"}),
    "hyper-util": ("0.1.22", {"tokio", "server", "http1"}),
    "http-body-util": ("0.1.5", set()),
    "http": ("1.6.0", set()),
    "prost": ("0.14.6", set()),
    "prost-types": ("0.14.6", set()),
    "flate2": ("1.1.9", {"rust_backend"}),
    "subtle": ("2.6.1", set()),
    "zeroize": ("1.9.2", set()),
    "bytes": ("1.12.2", set()),
}
deps = [d for d in root["dependencies"] if d["kind"] in (None, "normal")]
names = {d["name"] for d in deps}
if names != set(pins):
    print(f"unexpected direct dependencies: {sorted(names)}", file=sys.stderr)
    sys.exit(1)
for dep in deps:
    want, features = pins[dep["name"]]
    if dep["req"] != "=" + want:
        print(f"dependency pin mismatch: {dep['name']} req={dep['req']} expected=={want}", file=sys.stderr)
        sys.exit(1)
    actual = set(dep.get("features", []))
    if dep["name"] == "rusqlite":
        if "bundled" not in actual or "backup" in actual:
            print(f"rusqlite features invalid: {sorted(actual)}", file=sys.stderr)
            sys.exit(1)
    elif dep["name"] == "flate2":
        if actual != {"rust_backend"} or dep.get("uses_default_features", True):
            print(f"flate2 must disable defaults and use rust_backend: {sorted(actual)}", file=sys.stderr)
            sys.exit(1)
    elif dep["name"] in {"tokio", "hyper", "hyper-util"}:
        if not features.issubset(actual):
            print(f"{dep['name']} features missing: {sorted(features - actual)}", file=sys.stderr)
            sys.exit(1)
        if dep["name"] == "tokio" and "full" in actual:
            print("tokio full feature is forbidden", file=sys.stderr)
            sys.exit(1)
    elif dep["name"] in pins:
        if features and features != actual:
            print(f"{dep['name']} features mismatch: {sorted(actual)}", file=sys.stderr)
            sys.exit(1)
if root["source"] is not None:
    print("tracepatrol must be the workspace root package", file=sys.stderr)
    sys.exit(1)
lock = open("Cargo.lock").read()
for forbidden in ["name = \"prost-build\"", "name = \"tonic\"", "name = \"opentelemetry"]:
    if forbidden in lock:
        print(f"forbidden package in Cargo.lock: {forbidden}", file=sys.stderr)
        sys.exit(1)
print("dependencies: exact pins/features ok; no Patrol/tonic/prost-build/otel")
PY
