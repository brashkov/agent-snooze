#!/bin/bash
# Live test of 0.4.0 cmux native hibernation with a REAL claude. Run it FROM INSIDE a cmux tab.
#
#   test/live-cmux-hibernate.sh                  phase 1: hibernate + wake one throwaway agent, then clean up
#   test/live-cmux-hibernate.sh --restart-phase  phase 1, then hibernate it again and KEEP it for phase 2
#   test/live-cmux-hibernate.sh check-restart    phase 2 (after you quit and reopen cmux): the tab is still
#                                                hibernated, wakes into the SAME session, then cleans up
#   test/live-cmux-hibernate.sh cleanup          remove whatever a kept phase 2 left behind
#
# Touches nothing else: its own workspace (created unfocused, so off screen), a claude in the trusted folder
# ~/.agent-snooze-livetest, `--only <that pid>`, and the dry run must name exactly that tab before --apply.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
SNOOZE=(node "$ROOT/bin/agent-snooze.js")
CM="$(command -v cmux || echo /Applications/cmux.app/Contents/Resources/bin/cmux)"
NAME="SNZ-HIB"
WSNAME="snooze-hib-test"
DIR="$HOME/.agent-snooze-livetest"   # fixed folder: Claude asks to trust it once (answer Yes), later runs skip the screen
STATE="$HOME/.agent-snooze-livetest-hib.state"
TESTSURF=""; WS=""; SURF=""; PID=""; NEW=""; SID=""; FAILED=0; KEEP=0
MODE="${1:-run}"

ok()   { echo "  ✅ $*"; }
bad()  { echo "  ❌ $*"; FAILED=1; }
info() { echo "  ·  $*"; }
screen() { "$CM" read-screen --workspace "$WS" ${SURF:+--surface "$SURF"} --lines 25 2>&1; }
dump() {
  echo "  ---- dump ----"
  echo "  screen of the test tab:"; screen | sed 's/^/    | /'
  echo "  test tab node in cmux tree:"; surface_node | head -c 2500 | sed 's/^/    | /'; echo
  echo "  agent-snooze log (last 15):"; tail -15 "$HOME/.agent-snooze/agent-snooze.log" 2>/dev/null | sed 's/^/    | /'
  echo "  parked:"; "${SNOOZE[@]}" parked 2>&1 | sed 's/^/    | /'
}
cwd_of() { [ -n "$1" ] && lsof -a -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p'; }
pid_in_dir() { for p in $(pgrep -x claude); do [ "$(cwd_of "$p")" = "$DIR" ] && echo "$p"; done | tail -1; }
pidfile_field() { python3 -I -c "import json,sys;print(json.load(open(sys.argv[1])).get(sys.argv[2],''))" "$HOME/.claude/sessions/$1.json" "$2" 2>/dev/null; }
surf_of_pid() { ps eww -o command= -p "$1" 2>/dev/null | grep -oE 'CMUX_SURFACE_ID=[0-9A-Fa-f-]{36}' | tail -1 | cut -d= -f2 | tr a-f A-F; }
wait_for() { local secs=$1; shift; for _ in $(seq 1 $((secs * 2))); do "$@" && return 0; sleep 0.5; done; return 1; }
# The cmux tree node of the test surface (by ref or UUID), as JSON. Used for the hibernation state, if cmux shows it.
surface_node() { "$CM" tree --all --json 2>/dev/null | python3 -I -c '
import json,sys
want = {s.upper() for s in sys.argv[1:] if s}
def w(n):
    if isinstance(n,dict):
        ids = {str(n.get(k,"")).upper() for k in ("ref","id","uuid","surface_id")}
        if want & ids: print(json.dumps(n)); sys.exit(0)
        for v in n.values(): w(v)
    elif isinstance(n,list):
        for v in n: w(v)
try: w(json.load(sys.stdin))
except SystemExit: raise
except Exception: pass' "$SURF" "$TESTSURF"; }
# Find "<workspace ref> <surface ref>" for the tab named $NAME inside a workspace titled $WSNAME (after a restart, ids change).
find_by_names() { "$CM" tree --all --json 2>/dev/null | python3 -I -c '
import json,sys
ws_name, tab = sys.argv[1], sys.argv[2]
hits = []
def strs(n):
    return [v for v in n.values() if isinstance(v,str)] if isinstance(n,dict) else []
def w(n, ws):
    if isinstance(n,dict):
        r = str(n.get("ref",""))
        if r.startswith("workspace:") and ws_name in strs(n): ws = r
        if ws and (r.startswith("surface:") or n.get("type") == "terminal") and tab in strs(n): hits.append((ws, r or n.get("id")))
        for v in n.values(): w(v, ws)
    elif isinstance(n,list):
        for v in n: w(v, ws)
try: w(json.load(sys.stdin), None)
except Exception: pass
if len(hits) == 1: print(*hits[0])' "$WSNAME" "$1"; }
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
except SystemExit: raise
except Exception: pass'; }
tab_surface_id() {
  rm -f "$DIR/surface-id"
  "$CM" send --workspace "$WS" --surface "$SURF" -- "printf %s \"\$CMUX_SURFACE_ID\" > '$DIR/surface-id'; clear" >/dev/null 2>&1
  "$CM" send-key --workspace "$WS" --surface "$SURF" enter >/dev/null 2>&1
  wait_for 10 test -s "$DIR/surface-id" && tr a-f A-F < "$DIR/surface-id"
}
record_method() { "${SNOOZE[@]}" parked --json 2>/dev/null | python3 -I -c '
import json,sys
for r in json.load(sys.stdin):
    if r.get("sessionId") == sys.argv[1]: print(r.get("method") or ""); break' "$1"; }
cleanup() {
  for p in $NEW $PID $(pid_in_dir); do [ "$(cwd_of "$p")" = "$DIR" ] && kill "$p" 2>/dev/null; done
  sleep 1
  [ -n "$SID" ] && "${SNOOZE[@]}" wake --dismiss --session "claude-$SID" >/dev/null 2>&1
  [ -n "$WS" ] && "$CM" close-workspace --workspace "$WS" >/dev/null 2>&1
  rm -f "$DIR"/* "$STATE" 2>/dev/null   # keep the (trusted) folder itself
  find "$HOME/.claude/projects" -maxdepth 1 -type d -name "*agent-snooze-livetest" -newer "$DIR" -exec rm -rf {} + 2>/dev/null
}
die() { bad "$*"; dump; cleanup; echo "SOME CHECKS FAILED"; exit 1; }
trap 'echo; echo "Interrupted"; cleanup; exit 1' INT TERM

[ -n "${CMUX_SURFACE_ID:-}${CMUX_WORKSPACE_ID:-}" ] || { echo "Run this inside a cmux tab."; exit 1; }
command -v node >/dev/null || { echo "node not found"; exit 1; }
HELP=$("$CM" agent hibernate --help 2>&1)
if echo "$HELP" | grep -qi "unknown command" || ! echo "$HELP" | grep -qi hibernate; then
  HELP2=$("$CM" agent-hibernation --help 2>&1)
  echo "$HELP2" | grep -qiE 'hibernate *\| *wake' || { echo "This cmux ($("$CM" --version 2>&1 | head -1)) has no \`agent hibernate\`. Update cmux, then run this again."; exit 2; }
fi
mkdir -p "$DIR"; DIR="$(cd "$DIR" && pwd -P)"
T0=$(date +%s)

# Hibernate the test claude ($PID) with agent-snooze: dry run must name exactly the test tab, then --apply.
# cmux refuses for a few seconds after activity (recently_active) or before its hook reports idle: retried a few times.
hibernate_test() {
  [ "$(cwd_of "$PID")" = "$DIR" ] || die "pid $PID is no longer the test claude; not applying"
  local DRY LINE SOUT try
  DRY=$("${SNOOZE[@]}" --days 0 --only "$PID" 2>&1); echo "$DRY" | sed 's/^/    | dry: /' | tail -3
  LINE=$(echo "$DRY" | grep "WOULD-HIBERNATE (cmux native) claude pid $PID ")
  [ -n "$LINE" ] || die "dry run does not say WOULD-HIBERNATE (cmux native) for pid $PID; NOT applying"
  [ "$(echo "$DRY" | grep -cE 'WOULD-(HIBERNATE|SNOOZE)')" = 1 ] || die "dry run would act on more than the test pid; NOT applying"
  echo "$LINE" | grep -qF "[cmux $TESTSURF \"$NAME\"]" || die "dry run names another tab (want [cmux $TESTSURF \"$NAME\"]): $LINE; NOT applying"
  ok "dry run: WOULD-HIBERNATE (cmux native), names exactly the test tab $TESTSURF \"$NAME\""
  for try in 1 2 3 4 5; do
    SOUT=$("${SNOOZE[@]}" --days 0 --only "$PID" --apply 2>&1)
    echo "$SOUT" | grep -q "HIBERNATED (cmux native) claude pid $PID " && break
    if echo "$SOUT" | grep -qE 'refused hibernate: .*(recently_active|lifecycle_unknown|agent_busy|teardown_in_progress)' && [ "$try" -lt 5 ]; then
      info "cmux: $(echo "$SOUT" | grep -o 'refused hibernate: [^[]*' | head -1); retrying in 8s"; sleep 8; continue
    fi
    break
  done
  echo "$SOUT" | sed 's/^/    | /' | tail -5
  echo "$SOUT" | grep -q "refused hibernate" && ! echo "$SOUT" | grep -q "HIBERNATED" && die "cmux refused: $(echo "$SOUT" | grep -o 'refused hibernate: .*' | head -1)"
  echo "$SOUT" | grep -q "HIBERNATED (cmux native) claude pid $PID " && ok "HIBERNATED (cmux native)" || die "no HIBERNATED line"
  echo "$SOUT" | grep -qE "SNOOZED|ABORT-PARK" && bad "classic kill/park path ran: $(echo "$SOUT" | grep -E 'SNOOZED|ABORT-PARK' | head -1)"
  wait_for 10 sh -c "! kill -0 $PID 2>/dev/null" && ok "agent pid $PID is gone (cmux killed it, agent-snooze sent nothing)" || bad "pid $PID still alive"
  local R; R=""; for _ in $(seq 1 12); do R=$(pid_in_dir); [ -n "$R" ] && break; sleep 0.5; done
  [ -z "$R" ] && ok "no claude came back by itself (6s)" || { NEW="$R"; bad "a claude is running in the test folder again (pid $R) without a wake"; }
  if surface_node | grep -qi hibernat; then ok "cmux tree shows the test tab hibernated"; else info "cmux tree has no hibernation field for the tab (not queryable); skipped"; fi
  [ "$(record_method "$SID")" = "cmux-hibernate" ] && ok "parked record for $SID has method cmux-hibernate" || bad "parked record method is '$(record_method "$SID")', want cmux-hibernate"
}

# Wake via agent-snooze (cmux agent wake on the record's surface); fall back to `cmux agent wake <ref>` only if asked.
wake_test() {
  local WOUT NSID
  WOUT=$("${SNOOZE[@]}" wake --session "$SID" 2>&1); echo "$WOUT" | sed 's/^/    | wake: /' | tail -4
  if ! echo "$WOUT" | grep -qE "Woke|resuming|already running"; then
    [ "${1:-}" = "allow-ref" ] || die "agent-snooze wake did not wake it"
    info "agent-snooze wake could not use the stored surface id (expected after a restart); waking by ref $SURF"
    "$CM" agent wake "$SURF" --workspace "$WS" --json 2>&1 | sed 's/^/    | cmux: /'
  fi
  NEW=""; for _ in $(seq 1 90); do NEW=$(pid_in_dir); [ -n "$NEW" ] && [ "$NEW" != "$PID" ] && break; NEW=""; sleep 0.5; done
  [ -n "$NEW" ] || die "claude did not come back after wake"
  wait_for 20 test -f "$HOME/.claude/sessions/$NEW.json"
  NSID=$(pidfile_field "$NEW" sessionId)
  [ "$NSID" = "$SID" ] && ok "SAME session $SID running again (pid $NEW)" || bad "new pid $NEW has session '$NSID', expected $SID"
  local NS; NS=$(surf_of_pid "$NEW")
  if [ "${1:-}" = "allow-ref" ]; then [ -n "$NS" ] && ok "it runs in cmux surface $NS" || bad "new claude carries no cmux surface"
  else [ "$NS" = "$TESTSURF" ] && ok "it runs in the SAME surface $TESTSURF" || bad "new claude carries surface '$NS', not $TESTSURF"; fi
  "${SNOOZE[@]}" parked >/dev/null 2>&1   # prunes records whose session runs again
  "${SNOOZE[@]}" is-parked "$SID" && bad "record still parked after wake" || ok "parked record cleared"
}

# ---------------- phase 2 ----------------
if [ "$MODE" = "check-restart" ] || [ "$MODE" = "cleanup" ]; then
  [ -f "$STATE" ] || { echo "No kept phase-2 state ($STATE). Run: $0 --restart-phase"; exit 1; }
  # shellcheck disable=SC1090
  . "$STATE"   # SID, PID, TESTSURF
  set -- $(find_by_names "$NAME"); WS="${1:-}"; SURF="${2:-}"
  if [ "$MODE" = "cleanup" ]; then cleanup; echo "cleaned up"; exit 0; fi
  echo "Phase 2: after a cmux restart"
  [ -n "$WS" ] && [ -n "$SURF" ] && ok "found the test tab \"$NAME\" in workspace \"$WSNAME\" ($WS $SURF)" || die "test tab \"$NAME\" not found in workspace \"$WSNAME\" after the restart"
  R=$(pid_in_dir)
  [ -z "$R" ] && ok "no claude running for it: still hibernated across the restart" || { NEW="$R"; bad "cmux started claude again at restart (pid $R), so the tab did not stay hibernated (Settings > Terminal > Resume Agent Sessions on Reopen?)"; }
  if surface_node | grep -qi hibernat; then ok "cmux tree shows the tab hibernated"; else info "cmux tree has no hibernation field for the tab (not queryable)"; fi
  [ "$(record_method "$SID")" = "cmux-hibernate" ] && ok "parked record kept (method cmux-hibernate)" || info "parked record method: '$(record_method "$SID")'"
  NOWSURF=$(surface_node | python3 -I -c 'import json,sys
try: n=json.load(sys.stdin); print(next((str(n[k]).upper() for k in ("id","uuid","surface_id") if k in n), ""))
except Exception: pass')
  if [ -n "$NOWSURF" ] && [ "$NOWSURF" = "$TESTSURF" ]; then info "surface id survived the restart"; else info "surface id after restart: '${NOWSURF:-unknown}' (was $TESTSURF)"; TESTSURF="${NOWSURF:-$TESTSURF}"; fi
  [ -z "$R" ] && wake_test allow-ref
  [ "$FAILED" = 0 ] || dump
  cleanup; ok "cleaned up"
  [ "$FAILED" = 0 ] && echo "ALL PASSED (restart)" || { echo "SOME CHECKS FAILED"; exit 1; }
  exit 0
fi
[ "$MODE" = "--restart-phase" ] && KEEP=1
[ "$MODE" = "run" ] || [ "$KEEP" = 1 ] || { echo "usage: $0 [--restart-phase | check-restart | cleanup]"; exit 2; }

# ---------------- phase 1 ----------------
echo "1. Throwaway workspace (unfocused, off screen) + tab named $NAME"
OUT=$("$CM" new-workspace --name "$WSNAME" --cwd "$DIR" --focus false 2>&1)
WS=$(echo "$OUT" | grep -oE 'workspace:[0-9]+|[0-9A-Fa-f]{8}-[0-9A-Fa-f-]{27}' | head -1)
[ -n "$WS" ] || die "could not create workspace: $OUT"
for _ in $(seq 1 20); do SURF=$(first_surface); [ -n "$SURF" ] && break; sleep 0.5; done
[ -n "$SURF" ] || die "no terminal surface in $WS"
"$CM" rename-tab --workspace "$WS" --surface "$SURF" "$NAME" >/dev/null 2>&1
TESTSURF=$(tab_surface_id)
[ -n "$TESTSURF" ] || die "the test tab did not report its CMUX_SURFACE_ID"
[ "$TESTSURF" != "$(printf %s "${CMUX_SURFACE_ID:-}" | tr a-f A-F)" ] || die "test tab reports the caller's own surface id"
ok "workspace $WS, tab $SURF = surface $TESTSURF (reported by the tab's own shell)"

echo "2. Start a real claude in it (typed into the tab's shell, so cmux's wrapper + hooks run)"
"$CM" send --workspace "$WS" --surface "$SURF" -- "unset CLAUDECODE CLAUDE_CODE_ENTRYPOINT CLAUDE_CODE_CHILD_SESSION AI_AGENT; claude 'say hi in 3 words'" >/dev/null 2>&1
"$CM" send-key --workspace "$WS" --surface "$SURF" enter >/dev/null 2>&1
for _ in $(seq 1 200); do
  PID=$(pid_in_dir)
  [ -n "$PID" ] && [ -f "$HOME/.claude/sessions/$PID.json" ] && break
  if [ -z "${ASKED:-}" ] && screen | grep -qi "trust this folder"; then ASKED=1; echo "  👉 Claude asks to trust $DIR. Switch to the $NAME tab (workspace $WSNAME), pick 'Yes, I trust this folder', then switch BACK here (the tab must be off screen to hibernate). Waiting up to 100s..."; fi
  sleep 0.5
done
[ -n "$PID" ] && [ -f "$HOME/.claude/sessions/$PID.json" ] || die "claude did not start in $DIR (or wrote no session file)"
SID=$(pidfile_field "$PID" sessionId)
wait_for 60 sh -c "[ \"\$(python3 -I -c 'import json,sys;print(json.load(open(sys.argv[1])).get(\"status\",\"\"))' '$HOME/.claude/sessions/$PID.json' 2>/dev/null)\" = idle ]" || die "claude $PID never went idle"
[ "$(surf_of_pid "$PID")" = "$TESTSURF" ] || die "claude $PID carries surface '$(surf_of_pid "$PID")', not the test tab $TESTSURF"
ok "claude pid $PID, session $SID, idle, in the test surface"
info "waiting 8s so cmux sees it quiet (it refuses within 5s of activity)"; sleep 8

echo "3. Hibernate (agent-snooze --only $PID --apply -> cmux agent hibernate)"
hibernate_test

echo "4. Wake (agent-snooze wake --session $SID -> cmux agent wake)"
wake_test

if [ "$KEEP" = 1 ] && [ "$FAILED" = 0 ]; then
  echo "5. Hibernate again and KEEP it for the restart check"
  PID="$NEW"; NEW=""
  wait_for 60 sh -c "[ \"\$(python3 -I -c 'import json,sys;print(json.load(open(sys.argv[1])).get(\"status\",\"\"))' '$HOME/.claude/sessions/$PID.json' 2>/dev/null)\" = idle ]" || die "claude $PID never went idle"
  sleep 8
  hibernate_test
  if [ "$FAILED" = 0 ]; then
    printf 'SID=%s\nPID=%s\nTESTSURF=%s\n' "$SID" "$PID" "$TESTSURF" > "$STATE"
    echo
    echo "Phase 1 PASSED. The test tab \"$NAME\" (workspace \"$WSNAME\") is hibernated and kept."
    echo "Phase 2: quit cmux (Cmd-Q), reopen it, do NOT open the $WSNAME workspace, then in any cmux tab run:"
    echo "    $0 check-restart"
    echo "(to drop it instead:  $0 cleanup)"
    exit 0
  fi
fi

[ "$FAILED" = 0 ] || dump
echo "6. Cleanup"; cleanup; ok "test claude closed, workspace closed, temp files and transcript removed ($(( $(date +%s) - T0 ))s)"
if [ "$FAILED" = 0 ]; then
  echo "ALL PASSED"
  [ "$KEEP" = 1 ] || echo "Optional restart check: $0 --restart-phase, then quit and reopen cmux, then $0 check-restart"
else echo "SOME CHECKS FAILED"; exit 1; fi
