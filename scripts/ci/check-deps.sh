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
    "patrol", "tonic", "tokio", "hyper", "prost", "prost-types",
    "flate2", "subtle", "zeroize", "bytes",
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
allowed = {"rusqlite", "serde", "serde_json", "thiserror", "sha2", "hex", "getrandom"}
deps = [d for d in root["dependencies"] if d["kind"] in (None, "normal")]
names = {d["name"] for d in deps}
if names != allowed:
    print(f"unexpected direct dependencies: {sorted(names)}", file=sys.stderr)
    sys.exit(1)
pins = {
    "rusqlite": "0.44.0",
    "serde": "1.0.228",
    "serde_json": "1.0.150",
    "thiserror": "2.0.21",
    "sha2": "0.10.9",
    "hex": "0.4.3",
    "getrandom": "0.4.4",
}
for dep in deps:
    want = pins[dep["name"]]
    if dep["req"] != "=" + want:
        print(
            f"dependency pin mismatch: {dep['name']} req={dep['req']} expected=={want}",
            file=sys.stderr,
        )
        sys.exit(1)
    if dep["name"] == "rusqlite":
        feats = set(dep.get("features", []))
        if "bundled" not in feats or "backup" in feats:
            print(f"rusqlite features invalid: {sorted(feats)}", file=sys.stderr)
            sys.exit(1)
if root["source"] is not None:
    print("tracepatrol must be the workspace root package", file=sys.stderr)
    sys.exit(1)
print("dependencies: pinned direct set ok; no Patrol/tonic/tokio/hyper/prost/otel")
PY
