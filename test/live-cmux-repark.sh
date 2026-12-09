#!/bin/bash
# Live cmux REPARK test with a REAL claude. Run it FROM INSIDE a cmux tab (cmux only accepts commands from its own tabs).
# Snoozes a throwaway claude in its own workspace (tab SNZ-RP), then simulates a cmux restart: closes that workspace and
# opens a fresh one with the same tab name + folder (new surface id, new tty, plain shell: what cmux restores).
# `repark --session <id>` (dry run, then --apply) must find that tab by name + cwd, type the 💤 prompt, rename the tab
# to "💤 SNZ-RP", update the record; Enter must resume the SAME session. Only the test session is reparked.
# Cleans up workspaces, temp dir, transcript, parked record. About 60s (most of it claude starting).
set -u
export AGENT_SNOOZE_EXPERIMENTAL_CMUX=1   # cmux is opt-in until these tests pass
# 0.3.2 safety: the tab reports its own CMUX_SURFACE_ID; the claude must carry the same id; the snooze/repark DRY RUN
# must name exactly that surface + name before anything is applied. Otherwise the script stops before --apply.
ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
SNOOZE=(node "$ROOT/bin/agent-snooze.js")
CM="$(command -v cmux || echo /Applications/cmux.app/Contents/Resources/bin/cmux)"
NAME="SNZ-RP"
DIR="$HOME/.agent-snooze-livetest"   # fixed folder: Claude asks to trust it once (answer Yes), later runs skip the screen
TESTSURF=""; NEWSURF=""; WS=""; WS2=""; SURF=""; PID=""; NEW=""; SID=""; FAILED=0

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
  [ -n "$WS2" ] && "$CM" close-workspace --workspace "$WS2" >/dev/null 2>&1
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
OUT=$("$CM" new-workspace --name snooze-rp-test --cwd "$DIR" --focus false 2>&1)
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
  if screen | grep -qi "trust this folder" && [ -z "${ASKED:-}" ]; then ASKED=1; echo "  👉 Claude asks to trust the test folder ($DIR). Switch to the SNZ-RP tab, pick 'Yes, I trust this folder', then come back. Waiting 60s..."; fi
  sleep 0.5
done
[ -n "$PID" ] || die "claude did not start in $DIR"
for _ in $(seq 1 160); do
  [ -f "$HOME/.claude/sessions/$PID.json" ] && break
  if [ -z "${ASKED:-}" ] && screen | grep -qi "trust this folder"; then ASKED=1; echo "  👉 Claude asks to trust the test folder ($DIR). Switch to the SNZ-RP tab, pick 'Yes, I trust this folder', then come back. Waiting up to 80s..."; fi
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
wait_for 20 grep -qF "\"$NAME\"" "$SESSFILE" || info "cmux has not saved the tab name yet"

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


echo "4. Simulate a cmux restart: close the workspace, open a fresh one with the same tab name + folder"
wait_for 8 screen_has "is asleep" && ok "💤 prompt was showing before the 'restart'" || bad "no 💤 prompt before the restart"
OLDSURF="$SURF"
"$CM" close-workspace --workspace "$WS" >/dev/null 2>&1; WS=""
OUT=$("$CM" new-workspace --name snooze-rp-test2 --cwd "$DIR" --focus false 2>&1)
WS2=$(echo "$OUT" | grep -oE 'workspace:[0-9]+|[0-9A-Fa-f]{8}-[0-9A-Fa-f-]{27}' | head -1)
[ -n "$WS2" ] || die "could not create the second workspace: $OUT"
WS="$WS2"; WS2=""   # screen/title helpers read $WS; cleanup closes it
SURF=""
for _ in $(seq 1 20); do SURF=$(first_surface); [ -n "$SURF" ] && break; sleep 0.5; done
[ -n "$SURF" ] || die "no terminal surface in the restored workspace"
"$CM" rename-tab --workspace "$WS" --surface "$SURF" "$NAME" >/dev/null 2>&1
wait_for 5 title_is "$NAME" && ok "restored tab $SURF named $NAME (was $OLDSURF), plain shell" || die "restored tab did not take the name"
NEWSURF=$(tab_surface_id)
[ -n "$NEWSURF" ] && [ "$NEWSURF" != "$TESTSURF" ] || die "restored tab did not report a new CMUX_SURFACE_ID ($NEWSURF)"
ok "restored tab is surface $NEWSURF"
sleep 2
screen_has "is asleep" && bad "restored tab already shows a 💤 prompt (test is not clean)" || ok "restored tab is a plain shell, no 💤"

echo "5. repark (dry run, then --apply), only this session"
DOUT=$("${SNOOZE[@]}" repark --session "$SID" 2>&1); echo "$DOUT" | sed 's/^/    | /' | tail -4
echo "$DOUT" | grep -q "WOULD-REPARK .*tab name + cwd" && ok "dry run matched the tab by tab name + cwd" || bad "dry run did not match by tab name + cwd"
echo "$DOUT" | grep "WOULD-REPARK" | grep -qF "[cmux $NEWSURF \"$NAME\"]" || die "repark dry run does not name the restored test tab [cmux $NEWSURF \"$NAME\"]; NOT applying"
[ "$(echo "$DOUT" | grep -c WOULD-REPARK)" = 1 ] || die "repark dry run would touch more than one tab; NOT applying"
screen_has "is asleep" && bad "dry run typed something" || ok "dry run typed nothing"
AOUT=$("${SNOOZE[@]}" repark --apply --session "$SID" 2>&1); echo "$AOUT" | sed 's/^/    | /' | tail -4
echo "$AOUT" | grep -q "REPARKED" && ok "REPARKED" || bad "no REPARKED line"
wait_for 8 screen_has "is asleep" && ok "💤 message on screen" || bad "no 💤 message on screen"
screen | grep -q "Press Enter" && ok "message says Press Enter" || bad "no 'Press Enter' on screen"
wait_for 8 title_is "💤 $NAME" && ok "tab name is 💤 $NAME" || bad "tab name is not 💤 $NAME"
PJ=$("${SNOOZE[@]}" parked --json 2>/dev/null | python3 -I -c '
import json,sys
sid=sys.argv[1]
for r in json.load(sys.stdin):
    if r.get("sessionId")==sid: print(r.get("paneId"), r.get("tty"))' "$SID")
[ "${PJ%% *}" = "$NEWSURF" ] && ok "record now points at surface $NEWSURF ($PJ)" || bad "record points at '$PJ', expected surface $NEWSURF"

echo "6. Enter: wake"
"$CM" send-key --workspace "$WS" --surface "$SURF" enter >/dev/null 2>&1
for _ in $(seq 1 40); do NEW=$(pid_in_dir); [ -n "$NEW" ] && [ "$NEW" != "$PID" ] && break; NEW=""; sleep 0.5; done
[ -n "$NEW" ] || die "claude did not come back after Enter"
wait_for 15 test -f "$HOME/.claude/sessions/$NEW.json"
NSID=$(pidfile_field "$NEW" sessionId)
[ "$NSID" = "$SID" ] && ok "resumed the SAME session $SID (pid $NEW)" || bad "new pid $NEW has session '$NSID', expected $SID"
wait_for 8 title_is "$NAME" && ok "tab name back to $NAME" || bad "tab name not back to $NAME"
"${SNOOZE[@]}" is-parked "$SID" && bad "record still parked after wake" || ok "parked record cleared"

[ "$FAILED" = 0 ] || dump
echo "7. Cleanup"; cleanup; ok "test claude closed, workspaces closed, temp dir and transcript removed ($(( $(date +%s) - T0 ))s)"
[ "$FAILED" = 0 ] && echo "ALL PASSED" || { echo "SOME CHECKS FAILED"; exit 1; }
