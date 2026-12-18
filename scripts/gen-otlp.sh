#!/usr/bin/env bash
# Regenerate vendored prost bindings from the pinned OpenTelemetry proto snapshot.
# Requires protoc 36.0 and network/cargo cache for the separate gen-only project.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
EXPECTED_PROTOC="libprotoc 36.0"
ACTUAL_PROTOC="$(protoc --version)"
if [ "$ACTUAL_PROTOC" != "$EXPECTED_PROTOC" ]; then
    echo "protoc version mismatch: got '$ACTUAL_PROTOC', expected '$EXPECTED_PROTOC'" >&2
    exit 1
fi
cargo run --quiet --locked --manifest-path scripts/gen/Cargo.toml -- \
    "$ROOT/src/otlp/generated" "$ROOT/src/otlp/proto"
python3 scripts/ci/write-otlp-manifest.py "$ROOT"
echo "regenerated OTLP bindings from v1.12.0 commit ecc4a208ffff407fe3d29740ae7cc7f998e4a9d0"
