#!/usr/bin/env bash
set -euo pipefail
ROOT="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
cd "$ROOT"

test -s LICENSE
grep -q "MIT License" LICENSE
test -s README.md
test -s THIRD_PARTY_NOTICES.md
test -s Cargo.lock
test -s src/otlp/generated/LICENSE
test -s src/otlp/generated/NOTICE
grep -q 'Apache License' src/otlp/generated/LICENSE
grep -q 'OpenTelemetry' src/otlp/generated/NOTICE
grep -q 'channel = "1.95.0"' rust-toolchain.toml
test -s .github/workflows/ci.yml
if grep -Eqi 'continue-on-error|self-hosted|runs-on:.*tiered' .github/workflows/ci.yml; then
    echo "forbidden workflow setting" >&2
    exit 1
fi
if find . \( -path './.git' -o -path './target' \) -prune -o -type f \( -name '.env' -o -name '*.pem' -o -name '*.key' \) -print | grep -q .; then
    echo "forbidden secret-like file committed" >&2
    exit 1
fi
echo "repo hygiene: ok"
