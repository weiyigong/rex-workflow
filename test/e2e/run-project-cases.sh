#!/bin/sh
# Local, disposable servers only. Leave the run evidence for inspecting a failed case.
# Usage: run-project-cases.sh [e2e test file ...] [--testNamePattern=...]   (default: the project cases)
# What is asked for has to run: a case that skips itself is a failure here.
set -eu
cd "$(dirname "$0")/../.."
[ "$#" -gt 0 ] || set -- test/e2e/projectCases.test.ts

# UX.7 and UX.8 test the file viewer, which needs the file methods of the server. Each runs by itself, and no other
# case gets a server with them.
viewer=0 others=0 some=0
# By the file itself, whatever it is called on the way: a link to one of the two is that one, and a copy of the name elsewhere is not.
real() { node -p 'require("node:fs").realpathSync(process.argv[1])' "$1"; }
ux7=$(real test/e2e/ux7.test.ts) ux8=$(real test/e2e/ux8.test.ts)
for arg in "$@"; do
  case "$arg" in
    --testNamePattern=*) some=1 ;;
    -*) printf 'Not an option here: %s\n' "$arg" >&2; exit 2 ;;
    *)
      # A folder or a part of a name would bring one of the two to a server without the file methods, or another case to one with them.
      [ -f "$arg" ] || { printf 'Not a test file: %s\n' "$arg" >&2; exit 2; }
      case "$(real "$arg")" in
        "$ux7" | "$ux8") viewer=$((viewer + 1)) ;;
        *) others=1 ;;
      esac ;;
  esac
done
if [ "$viewer" -gt 1 ] || { [ "$viewer" -eq 1 ] && [ "$others" -eq 1 ]; }; then
  echo 'Run test/e2e/ux7.test.ts and test/e2e/ux8.test.ts each by itself: only they have a server with file methods.' >&2
  exit 2
fi
if [ "$viewer$others" = 00 ]; then
  echo 'Which test file?' >&2
  exit 2
fi
fs=--no-fs
[ "$viewer" -eq 0 ] || fs=

work=$(mktemp -d /tmp/rex-wf-cases.XXXXXX)
work=$(cd "$work" && pwd -P)
printf 'Project case evidence in %s\n' "$work"
export REXWF_E2E_SERVER="unix://$work/rex.sock" REXWF_E2E_DIR="$work/runs" REXWF_E2E_CONFIG="$work/init.lua"
# Of what the calling terminal has set for its own Rex and its own run, nothing gets in.
unset REX_SERVER REX_SESSION REX_BLOCK REX_CONFIG REX_WF_REX_SERVER REX_WF_STATE_DIR REX_WF_NODE REX_WF_RUN
# The server, the tests, the daemons and the panes all have this home, not that of the user.
mkdir "$work/home" "$work/runs"
printf '[user]\n\tname = t\n\temail = t@t\n' > "$work/home/.gitconfig" # who commits in the test repositories
export HOME="$work/home"
touch "$work/init.lua"

server_pid=
stop_case_server() {
  status=$?
  trap - EXIT HUP INT TERM
  if [ -n "$server_pid" ]; then
    kill -TERM "$server_pid" 2>/dev/null || true
    # One that does not stop by itself is not left behind.
    ( sleep 15; kill -KILL "$server_pid" ) > /dev/null 2>&1 &
    watch_pid=$!
    wait "$server_pid" 2>/dev/null || true
    kill "$watch_pid" 2>/dev/null || true
  fi
  exit "$status"
}
trap stop_case_server EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

rex server run --config "$work/init.lua" --restore=false $fs \
  --listen "$REXWF_E2E_SERVER" --state-dir "$work/server" > "$work/server.log" 2>&1 &
server_pid=$!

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

# The tests run on this very server, or fail (test/e2e/harness.ts).
REXWF_E2E_INSTANCE=$(rex -S "$REXWF_E2E_SERVER" --autostart=false whoami --json | node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).instance_id')
export REXWF_E2E_INSTANCE

node_modules/.bin/vitest run --reporter=verbose --reporter=json --outputFile.json="$work/results.json" "$@"
# With a pattern the other cases are left out on purpose, but one at least has to have run.
node -e '
  const [file, some] = process.argv.slice(1);
  const r = JSON.parse(require("node:fs").readFileSync(file, "utf8"));
  const left = some === "1" ? 0 : r.numPendingTests + r.numTodoTests;
  if (left || !r.numPassedTests) {
    console.error(`${left} of ${r.numTotalTests} cases did not run, ${r.numPassedTests} passed`);
    process.exit(1);
  }' "$work/results.json" "$some"
