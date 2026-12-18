#!/usr/bin/env bash
# Experimental local Claude Code otelHeadersHelper template: reads auth.token 0600 directly and
# prints the Authorization header JSON. It never reads TRACEPATROL_TOKEN from env or argv.
# Isolation limitation: same-UID processes can read the 0600 file; enable only if the installed
# Claude version is validated to not expose helper output in env/argv/transcripts.
set -u
usage_error() {
    echo '{"error":{"code":"usage","message":"usage error"}}' >&2
    exit 2
}
reject() {
    echo '{"error":{"code":"rejected","message":"invalid local auth token"}}' >&2
    exit 1
}
missing() {
    echo '{"error":{"code":"not_found","message":"not found"}}' >&2
    exit 1
}
state_dir=""
while [ $# -gt 0 ]; do
    case "$1" in
        --state-dir) [ $# -ge 2 ] || usage_error; state_dir="$2"; shift 2 ;;
        *) usage_error ;;
    esac
done
[ -n "$state_dir" ] || usage_error
file="$state_dir/auth.token"
if [ ! -e "$file" ]; then
    missing
fi
if [ -L "$file" ] || [ ! -f "$file" ]; then
    reject
fi
mode="$(stat -c '%a' "$file" 2>/dev/null || stat -f '%Lp' "$file" 2>/dev/null || true)"
if [ "$mode" != "600" ]; then
    reject
fi
token="$(tr -d '\r\n' < "$file")"
[ -n "$token" ] || reject
case "$token" in
    *[[:space:]]*|*[[:cntrl:]]*) reject ;;
esac
printf '{"Authorization":"Bearer %s"}\n' "$token"
