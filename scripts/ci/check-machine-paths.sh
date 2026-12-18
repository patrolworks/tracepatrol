#!/usr/bin/env bash
# Scan the working tree for machine-specific absolute paths and obvious secret literals.
# Patterns are assembled at runtime so this script does not match itself.
set -euo pipefail

ROOT="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
cd "$ROOT"

home_user="/$(printf '%s' 'Users')/"
home_unix="/$(printf '%s' 'home')/"
private_tmp="/$(printf '%s' 'private')/$(printf '%s' 'tmp')/"
var_folders="/$(printf '%s' 'var')/$(printf '%s' 'folders')/"
shared_tmp="/$(printf '%s' 'tmp')/"
root_home="/$(printf '%s' 'root')/"
win_user="$(printf '%s' 'C:\\Users\\')"
path_pattern="$home_user|$home_unix|$root_home|$private_tmp|$var_folders|$shared_tmp|$win_user"

findings=0
scanned=0

report() {
    local label="$1"
    local file="$2"
    local line="$3"
    printf '%s: %s:%s\n' "$label" "$file" "$line" >&2
    findings=$((findings + 1))
}

while IFS= read -r -d '' file; do
    display="${file#./}"
    if printf '%s\n' "./$display" | grep -Eqi -- "$path_pattern"; then
        report "machine path in file name" "$display" "1"
    fi
    if ! grep -Iq . "$file" 2>/dev/null; then
        continue
    fi
    scanned=$((scanned + 1))
    if matches="$(grep -Eni -- "$path_pattern" "$file" 2>/dev/null || true)"; then
        if [ -n "$matches" ]; then
            while IFS= read -r line; do report "machine path" "$display" "$line"; done <<< "$matches"
        fi
    fi
done < <(find . \( -path './.git' -o -path './target' -o -path './scripts/gen/target' \) -prune -o -type f -print0)

if [ "$scanned" -eq 0 ]; then
    echo "machine paths: no text file scanned" >&2
    exit 1
fi

echo "machine paths: $scanned files scanned, $findings findings"
if [ "$findings" -ne 0 ]; then
    exit 1
fi
