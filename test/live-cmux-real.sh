#!/bin/bash
# Live cmux test with a REAL claude. Run it FROM INSIDE a cmux tab (cmux only accepts commands from its own tabs).
# It makes its own throwaway workspace, starts claude there the way a person does (types `claude` into the tab's
# shell, so cmux's claude wrapper and hooks are in play), snoozes it with --only <its pid>, and checks:
#   no relaunch, the cmux resume binding is cleared, 💤 name + message, Enter resumes the SAME session, name restored.
# Touches nothing else: every cmux call names the test workspace, the snooze is --only the test pid (whose cwd is
# checked first). Cleans up the workspace, the temp dir, its transcript and any leftover parked record. ~60-90s.
set -u
export AGENT_SNOOZE_EXPERIMENTAL_CMUX=1   # cmux is opt-in until these tests pass
# 0.3.2 safety: the tab reports its own CMUX_SURFACE_ID; the claude must carry the same id; the snooze/repark DRY RUN
# must name exactly that surface + name before anything is applied. Otherwise the script stops before --apply.
ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
SNOOZE=(node "$ROOT/bin/agent-snooze.js")
CM="$(command -v cmux || echo /Applications/cmux.app/Contents/Resources/bin/cmux)"
NAME="SNZ-REAL"
DIR="$HOME/.agent-snooze-livetest"   # fixed folder: Claude asks to trust it once (answer Yes), later runs skip the screen
TESTSURF=""; WS=""; SURF=""; PID=""; NEW=""; SID=""; FAILED=0

ok()   { echo "  ✅ $*"; }
bad()  { echo "  ❌ $*"; FAILED=1; }
info() { echo "  ·  $*"; }
screen() { "$CM" read-screen --workspace "$WS" ${SURF:+--surface "$SURF"} --lines 25 2>&1; }
dump()   { echo "  screen of the test tab:"; screen | sed 's/^/    | /'; }
die()    { bad "$*"; dump; cleanup; echo "SOME CHECKS FAILED"; exit 1; }
cleanup() {
  for p in $NEW $PID; do [ "$(cwd_of "$p")" = "$DIR" ] && kill "$p" 2>/dev/null; done
  sleep 1
  [ -n "$SID" ] && "${SNOOZE[@]}" wake --dismiss --session "claude-$SID" >/dev/null 2>&1
  [ -n "$WS" ] && "$CM" close-workspace --workspace "$WS" >/dev/null 2>&1
  rm -f "$DIR"/* 2>/dev/null   # keep the (trusted) folder itself
  find "$HOME/.claude/projects" -maxdepth 1 -type d -name "*agent-snooze-livetest" -newer "$DIR" -exec rm -rf {} + 2>/dev/null
}
trap 'echo; echo "Interrupted"; cleanup; exit 1' INT TERM
cwd_of() { [ -n "$1" ] && lsof -a -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p'; }
pid_in_dir() { for p in $(pgrep -x claude); do [ "$(cwd_of "$p")" = "$DIR" ] && echo "$p"; done | tail -1; }
pidfile_field() { python3 -I -c "import json,sys;print(json.load(open(sys.argv[1])).get(sys.argv[2],''))" "$HOME/.claude/sessions/$1.json" "$2" 2>/dev/null; }
tree_strings() { "$CM" tree --json --workspace "$WS" 2>/dev/null | python3 -I -c '
import json,sys
def w(n):
    if isinstance(n,dict):
        for v in n.values(): w(v)
    elif isinstance(n,list):
        for v in n: w(v)
    elif isinstance(n,str): print(n)
try: w(json.load(sys.stdin))
except Exception: pass'; }
first_surface() { "$CM" tree --json --workspace "$WS" 2>/dev/null | python3 -I -c '
import json,sys
def w(n):
    if isinstance(n,dict):
        r = n.get("ref") or n.get("id")
        tty = n.get("tty") or n.get("ttyName") or n.get("tty_name")
        is_term = isinstance(tty,str) or n.get("type") == "terminal" or str(n.get("ref","")).startswith("surface:")
        if is_term and r: print(r); sys.exit(0)
        for v in n.values(): w(v)
    elif isinstance(n,list):
        for v in n: w(v)
try: w(json.load(sys.stdin))
except Exception: pass'; }
binding() { "$CM" surface resume show --json --workspace "$WS" --surface "$SURF" 2>&1; }
wait_for() { local secs=$1; shift; for _ in $(seq 1 $((secs * 2))); do "$@" && return 0; sleep 0.5; done; return 1; }
surf_of_pid() { ps eww -o command= -p "$1" 2>/dev/null | grep -oE 'CMUX_SURFACE_ID=[0-9A-Fa-f-]{36}' | tail -1 | cut -d= -f2 | tr a-f A-F; }
# ask the tab itself which surface it is (its shell's own $CMUX_SURFACE_ID), never a guess from ttys
tab_surface_id() {
  rm -f "$DIR/surface-id"
  "$CM" send --workspace "$WS" --surface "$SURF" -- "printf %s \"\$CMUX_SURFACE_ID\" > '$DIR/surface-id'; clear" >/dev/null 2>&1
  "$CM" send-key --workspace "$WS" --surface "$SURF" enter >/dev/null 2>&1
  wait_for 10 test -s "$DIR/surface-id" && tr a-f A-F < "$DIR/surface-id"
}
screen_has() { screen | grep -qF "$1"; }
title_is() { tree_strings | grep -qxF "$1"; }

[ -n "${CMUX_SURFACE_ID:-}${CMUX_WORKSPACE_ID:-}" ] || { echo "Run this inside a cmux tab."; exit 1; }
command -v node >/dev/null || { echo "node not found"; exit 1; }
mkdir -p "$DIR"; DIR="$(cd "$DIR" && pwd -P)"
T0=$(date +%s)

echo "1. Throwaway workspace + tab named $NAME"
OUT=$("$CM" new-workspace --name snooze-real-test --cwd "$DIR" --focus false 2>&1)
WS=$(echo "$OUT" | grep -oE 'workspace:[0-9]+|[0-9A-Fa-f]{8}-[0-9A-Fa-f-]{27}' | head -1)
[ -n "$WS" ] || die "could not create workspace: $OUT"
for _ in $(seq 1 20); do SURF=$(first_surface); [ -n "$SURF" ] && break; sleep 0.5; done   # terminal may start lazily
[ -n "$SURF" ] || { echo "  tree:"; "$CM" tree --json --workspace "$WS" 2>&1 | head -c 1500 | sed 's/^/    | /'; echo; die "no terminal surface in $WS"; }
"$CM" rename-tab --workspace "$WS" --surface "$SURF" "$NAME" >/dev/null 2>&1
wait_for 5 title_is "$NAME" && ok "workspace $WS, tab $SURF named $NAME" || die "tab did not take the name $NAME"
TESTSURF=$(tab_surface_id)
[ -n "$TESTSURF" ] || die "the test tab did not report its CMUX_SURFACE_ID"
[ "$TESTSURF" != "$(printf %s "${CMUX_SURFACE_ID:-}" | tr a-f A-F)" ] || die "test tab reports the caller's own surface id"
ok "test tab is surface $TESTSURF (reported by the tab's own shell)"

echo "2. Start a real claude in it (typed into the tab's shell, like a person: cmux's claude wrapper + hooks)"
"$CM" send --workspace "$WS" --surface "$SURF" -- "unset CLAUDECODE CLAUDE_CODE_ENTRYPOINT CLAUDE_CODE_CHILD_SESSION AI_AGENT; claude 'say hi in 3 words'" >/dev/null 2>&1
"$CM" send-key --workspace "$WS" --surface "$SURF" enter >/dev/null 2>&1
for _ in $(seq 1 40); do
  PID=$(pid_in_dir); [ -n "$PID" ] && break
  if screen | grep -qi "trust this folder" && [ -z "${ASKED:-}" ]; then ASKED=1; echo "  👉 Claude asks to trust the test folder ($DIR). Switch to the SNZ-REAL tab, pick 'Yes, I trust this folder', then come back. Waiting 60s..."; fi
  sleep 0.5
done
[ -n "$PID" ] || die "claude did not start in $DIR"
for _ in $(seq 1 160); do
  [ -f "$HOME/.claude/sessions/$PID.json" ] && break
  if [ -z "${ASKED:-}" ] && screen | grep -qi "trust this folder"; then ASKED=1; echo "  👉 Claude asks to trust the test folder ($DIR). Switch to the SNZ-REAL tab, pick 'Yes, I trust this folder', then come back. Waiting up to 80s..."; fi
  sleep 0.5
done
test -f "$HOME/.claude/sessions/$PID.json" || die "claude $PID wrote no ~/.claude/sessions/$PID.json (0.2.x finds claude sessions by that file)"
SID=$(pidfile_field "$PID" sessionId)
wait_for 40 sh -c "[ \"\$(python3 -I -c 'import json,sys;print(json.load(open(sys.argv[1])).get(\"status\",\"\"))' '$HOME/.claude/sessions/$PID.json' 2>/dev/null)\" = idle ]" \
  || die "claude $PID never went idle"
ok "claude pid $PID, session $SID, idle"
[ "$(surf_of_pid "$PID")" = "$TESTSURF" ] && ok "claude $PID runs in the test surface (its CMUX_SURFACE_ID)" || die "claude $PID carries surface '$(surf_of_pid "$PID")', not the test tab $TESTSURF"
binding | grep -qF "$SID" && info "cmux resume binding for the tab points at $SID (this is what can restart it)" \
  || info "no cmux resume binding seen for the tab before the snooze"
# the 💤 name comes from cmux's saved session file, which cmux writes every few seconds
SESSFILE="$HOME/Library/Application Support/cmux/session-com.cmuxterm.app.json"
wait_for 20 grep -qF "\"$NAME\"" "$SESSFILE" || info "cmux has not saved the tab name yet; the 💤 name check may fail"

echo "3. Snooze it (--only $PID --apply)"
[ "$(cwd_of "$PID")" = "$DIR" ] || die "pid $PID is no longer the test claude; not snoozing"
DRY=$("${SNOOZE[@]}" --days 0 --only "$PID" 2>&1); echo "$DRY" | sed 's/^/    | dry: /' | tail -3
LINE=$(echo "$DRY" | grep "WOULD-SNOOZE claude pid $PID ")
[ -n "$LINE" ] || die "dry run did not offer pid $PID; NOT applying"
[ "$(echo "$DRY" | grep -c WOULD-SNOOZE)" = 1 ] || die "dry run would snooze more than the test pid; NOT applying"
echo "$LINE" | grep -qF "[cmux $TESTSURF \"$NAME\"]" || die "dry run names another tab (want [cmux $TESTSURF \"$NAME\"]): $LINE; NOT applying"
ok "dry run names the test tab: surface $TESTSURF \"$NAME\""
SOUT=$("${SNOOZE[@]}" --days 0 --only "$PID" --apply 2>&1); echo "$SOUT" | sed 's/^/    | /' | tail -6
echo "$SOUT" | grep -q "ABORT-PARK" && bad "agent-snooze aborted the park: $(echo "$SOUT" | grep ABORT-PARK | head -1)"
echo "$SOUT" | grep "SNOOZING claude pid $PID " | grep -qF "[cmux $TESTSURF \"$NAME\"]" && ok "snooze log names the test tab ($TESTSURF \"$NAME\")" || bad "snooze log does not name the test tab $TESTSURF \"$NAME\""
echo "$SOUT" | grep "claude pid $PID " | grep -F "[cmux " | grep -vqF "[cmux $TESTSURF" && bad "snooze log mentions another cmux tab"
echo "$SOUT" | grep -q "SNOOZED claude pid $PID" && ok "snoozed, parked=$(echo "$SOUT" | grep -oE 'parked=[a-z]+' | head -1)" || bad "no SNOOZED line"
kill -0 "$PID" 2>/dev/null && bad "pid $PID still alive" || ok "pid $PID closed"

echo "4. No relaunch (watching 8s)"
RELAUNCH=""
for _ in $(seq 1 16); do RELAUNCH=$(pid_in_dir); [ -n "$RELAUNCH" ] && break; sleep 0.5; done
if [ -n "$RELAUNCH" ]; then NEW="$RELAUNCH"; die "claude came back by itself (pid $RELAUNCH)"; fi
ok "no claude restarted in the tab"
binding | grep -qF "$SID" && bad "cmux resume binding still points at $SID" || ok "cmux resume binding cleared"
wait_for 5 screen_has "is asleep" && ok "💤 message on screen" || bad "no 💤 message on screen"
screen | grep -q "Press Enter" && ok "message says Press Enter" || bad "no 'Press Enter' on screen"
wait_for 6 title_is "💤 $NAME" && ok "tab name is 💤 $NAME" || bad "tab name is not 💤 $NAME"

echo "5. Enter: wake"
"$CM" send-key --workspace "$WS" --surface "$SURF" enter >/dev/null 2>&1
for _ in $(seq 1 40); do NEW=$(pid_in_dir); [ -n "$NEW" ] && [ "$NEW" != "$PID" ] && break; NEW=""; sleep 0.5; done
[ -n "$NEW" ] || die "claude did not come back after Enter"
wait_for 15 test -f "$HOME/.claude/sessions/$NEW.json"
NSID=$(pidfile_field "$NEW" sessionId)
[ "$NSID" = "$SID" ] && ok "resumed the SAME session $SID (pid $NEW)" || bad "new pid $NEW has session '$NSID', expected $SID"
wait_for 8 title_is "$NAME" && ok "tab name back to $NAME" || bad "tab name not back to $NAME"
"${SNOOZE[@]}" is-parked "$SID" && bad "record still parked after wake" || ok "parked record cleared"

[ "$FAILED" = 0 ] || dump
echo "6. Cleanup"; cleanup; ok "test claude closed, workspace closed, temp dir and transcript removed ($(( $(date +%s) - T0 ))s)"
[ "$FAILED" = 0 ] && echo "ALL PASSED" || { echo "SOME CHECKS FAILED"; exit 1; }
