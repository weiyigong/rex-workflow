#!/bin/sh
# Local, disposable server only. Leave the run evidence for inspecting a failed case.
# Usage: run-project-cases.sh [e2e test file ...]   (default: the project cases)
set -eu
cd "$(dirname "$0")/../.."
work=$(mktemp -d /tmp/rex-wf-cases.XXXXXX)
work=$(cd "$work" && pwd -P)
printf 'Project case evidence in %s\n' "$work"
export REXWF_E2E_SERVER="unix://$work/rex.sock" REXWF_E2E_DIR="$work/runs" REXWF_E2E_CONFIG="$work/init.lua"
[ "$#" -gt 0 ] || set -- test/e2e/projectCases.test.ts
touch "$work/init.lua"
# Its file viewer needs the file methods, so ux7 has a server with them, under a home of its own.
fs=--no-fs home=$HOME
case "$*" in *ux7*) fs= home=$work/home; mkdir -p "$home" ;; esac
HOME="$home" rex server run --config "$work/init.lua" --restore=false $fs \
  --listen "$REXWF_E2E_SERVER" --state-dir "$work/server" > "$work/server.log" 2>&1 &
server_pid=$!
stop_case_server() {
  kill -TERM "$server_pid" 2>/dev/null || true
  wait "$server_pid" || true
}
trap stop_case_server EXIT
trap 'exit 1' HUP INT TERM

attempt=0
until [ -S "$work/rex.sock" ] && rex -S "$REXWF_E2E_SERVER" --autostart=false ls >/dev/null 2>&1
do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 60 ] || ! kill -0 "$server_pid" 2>/dev/null; then
    cat "$work/server.log" >&2
    exit 1
  fi
  sleep 0.2
done
pnpm exec vitest run --reporter=verbose "$@"
