#!/bin/bash
# Live cmux title test, no real claude. Run it FROM INSIDE a cmux tab (cmux only accepts commands from its own tabs).
# Makes a throwaway workspace named snooze-title-test, names its tab "DD-test", types the real wait line into it,
# and checks: tab title "💤 DD-test" while asleep, "DD-test" and RESUMED-OK after Enter. Takes ~15s.
# Uses a temp AGENT_SNOOZE_HOME and a fake record whose resume command is `echo RESUMED-OK`. Never touches real sessions.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
CM="$(command -v cmux || echo /Applications/cmux.app/Contents/Resources/bin/cmux)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/snz-title.XXXXXX")"; TMP="$(cd "$TMP" && pwd -P)"
NAME="DD-test"; WS=""; FAILED=0
cleanup() { [ -n "$WS" ] && "$CM" close-workspace --workspace "$WS" >/dev/null 2>&1; rm -rf "$TMP"; }
trap 'echo; echo "Interrupted"; cleanup; exit 1' INT TERM
ok()   { echo "  ✅ $*"; }
bad()  { echo "  ❌ $*"; FAILED=1; }
screen() { "$CM" read-screen --workspace "$WS" --lines 20 2>&1; }
dump() { echo "  screen of the test tab:"; screen | sed 's/^/    | /'; echo "  tree strings:"; tree_strings | grep -iE "dd-test|snooze" | sed 's/^/    | /'; }
tree_strings() { "$CM" tree --json --workspace "$WS" 2>/dev/null | python3 -c '
import json,sys
def w(n):
    if isinstance(n,dict):
        for v in n.values(): w(v)
    elif isinstance(n,list):
        for v in n: w(v)
    elif isinstance(n,str): print(n)
try: w(json.load(sys.stdin))
except Exception: pass'; }
# wait up to $1 seconds for the tree to contain exactly the line $2
wait_title() { for _ in $(seq 1 "$(( $1 * 2 ))"); do tree_strings | grep -qxF "$2" && return 0; sleep 0.5; done; return 1; }
wait_screen() { for _ in $(seq 1 "$(( $1 * 2 ))"); do screen | grep -qF "$2" && return 0; sleep 0.5; done; return 1; }

[ -n "${CMUX_SURFACE_ID:-}${CMUX_WORKSPACE_ID:-}" ] || { echo "Run this inside a cmux tab."; exit 1; }
command -v node >/dev/null || { echo "node not found"; exit 1; }

echo "1. Creating a throwaway workspace and naming its tab $NAME"
OUT=$("$CM" new-workspace --name snooze-title-test --cwd "$TMP" --focus false 2>&1)
WS=$(echo "$OUT" | grep -oE 'workspace:[0-9]+|[0-9A-Fa-f]{8}-[0-9A-Fa-f-]{27}' | head -1)
[ -n "$WS" ] || { echo "  ❌ could not create workspace: $OUT"; cleanup; exit 1; }
sleep 2
"$CM" rename-tab --workspace "$WS" "$NAME" >/dev/null 2>&1
wait_title 5 "$NAME" && ok "tab named $NAME" || { bad "tab did not take the name $NAME"; dump; cleanup; exit 1; }

echo "2. Writing a fake parked record (resume = echo RESUMED-OK) and the wait line"
LINE=$(AGENT_SNOOZE_HOME="$TMP/home" node --input-type=module -e "
import { writeParked, wakeTypedLine, q } from '$ROOT/src/park.js';
const rec = writeParked({ v: 2, agent: 'claude', sessionId: '00000000-0000-4000-8000-000000000001', cwd: '$TMP', label: '$NAME', tabName: '$NAME',
  resume: { argv: ['echo', 'RESUMED-OK'], cwd: '$TMP' }, idleDays: 3, pid: 1, tty: null, pane: null, method: 'cmux', mark: null, parkedAt: new Date().toISOString() }, process.env);
const cmd = 'AGENT_SNOOZE_HOME=' + q('$TMP/home') + ' node ' + q('$ROOT/bin/agent-snooze.js');
console.log(wakeTypedLine(rec, 'posix', cmd));
") || { echo "  ❌ could not build the wait line"; cleanup; exit 1; }
[ -n "$LINE" ] && ok "line built" || { bad "empty line"; cleanup; exit 1; }

echo "3. Typing it into the test tab"
"$CM" send --workspace "$WS" -- "$LINE" >/dev/null 2>&1
"$CM" send-key --workspace "$WS" enter >/dev/null 2>&1
wait_screen 8 "is asleep" && ok "💤 message on screen" || { bad "no 💤 message on screen"; dump; }
wait_title 6 "💤 $NAME" && ok "tab title is 💤 $NAME" || { bad "tab title is not 💤 $NAME"; dump; }

echo "4. Enter (wake)"
"$CM" send-key --workspace "$WS" enter >/dev/null 2>&1
wait_screen 10 "RESUMED-OK" && ok "RESUMED-OK on screen" || { bad "RESUMED-OK not on screen"; dump; }
wait_title 6 "$NAME" && ok "tab title back to $NAME" || { bad "tab title not back to $NAME"; dump; }

echo "5. Cleanup"; cleanup; ok "test workspace closed, temp state removed"
[ "$FAILED" = 0 ] && echo "ALL PASSED" || { echo "SOME CHECKS FAILED"; exit 1; }
