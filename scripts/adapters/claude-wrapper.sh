#!/usr/bin/env bash
set -u
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec "$DIR/flow-wrapper.sh" --harness "claude-code" --profile "claude" "$@"
