#!/usr/bin/env bash
# Validate vendored OTLP v1.12.0 proto/generated manifest hashes and Apache-2.0 attribution.
set -euo pipefail
ROOT="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
cd "$ROOT"

python3 - <<'PY'
import hashlib, pathlib, sys
root = pathlib.Path('.')
manifest = root / 'src/otlp/generated/MANIFEST.sha256'
if not manifest.is_file():
    print('otlp proto: missing manifest', file=sys.stderr)
    sys.exit(1)
lines = [line.strip() for line in manifest.read_text().splitlines() if line.strip()]
if len(lines) < 10:
    print('otlp proto: manifest too short', file=sys.stderr)
    sys.exit(1)
paths = set()
for line in lines:
    digest, rel = line.split(None, 1)
    path = root / rel
    if not path.is_file():
        print(f'otlp proto: missing file {rel}', file=sys.stderr)
        sys.exit(1)
    actual = hashlib.sha256(path.read_bytes()).hexdigest()
    if actual != digest:
        print(f'otlp proto: hash mismatch {rel}', file=sys.stderr)
        sys.exit(1)
    paths.add(rel)
for required in [
    'src/otlp/generated/LICENSE',
    'src/otlp/generated/NOTICE',
    'src/otlp/generated/opentelemetry.proto.collector.logs.v1.rs',
    'src/otlp/generated/opentelemetry.proto.collector.metrics.v1.rs',
    'src/otlp/generated/opentelemetry.proto.collector.trace.v1.rs',
]:
    if required not in paths:
        print(f'otlp proto: manifest missing {required}', file=sys.stderr)
        sys.exit(1)
license_text = (root / 'src/otlp/generated/LICENSE').read_text()
notice_text = (root / 'src/otlp/generated/NOTICE').read_text()
if 'Apache License' not in license_text or 'Version 2.0' not in license_text:
    print('otlp proto: Apache-2.0 LICENSE missing/incorrect', file=sys.stderr)
    sys.exit(1)
if 'OpenTelemetry' not in notice_text or 'Apache License' not in notice_text:
    print('otlp proto: NOTICE attribution missing', file=sys.stderr)
    sys.exit(1)
if 'ecc4a208ffff407fe3d29740ae7cc7f998e4a9d0' not in notice_text:
    print('otlp proto: NOTICE pin commit missing', file=sys.stderr)
    sys.exit(1)
if (root / 'build.rs').exists():
    print('otlp proto: build.rs is forbidden (build must not need protoc/network)', file=sys.stderr)
    sys.exit(1)
root_lock = (root / 'Cargo.lock').read_text()
if 'name = "prost-build"' in root_lock:
    print('otlp proto: prost-build must not be in root Cargo.lock', file=sys.stderr)
    sys.exit(1)
print('otlp proto: manifest hashes and Apache-2.0 LICENSE/NOTICE ok')
PY
