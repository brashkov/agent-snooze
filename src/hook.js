// `agent-snooze init zsh|bash|fish` prints a snippet for the shell rc file.
// On load it records "<shell pid> v2" in <state>/hooks/<ttykey>. When agent-snooze parks a session whose
// parent is this shell, it writes <state>/hooks/<ttykey>.parked = "<shell pid> <agent>-<sessionId>".
// Before each prompt the shell reads that file with builtins only (no process spawned) and, when the pid is
// its own, runs `wake --emit --lazy --session <key>`, which prints a line that waits with printf + read and
// only then starts Node, so the waiting prompt costs no memory. _agent_snooze_ask marks "prompt shown";
// if Ctrl-C aborts the wait, the next prompt dismisses the parked record instead of asking again.
import { selfCommand } from './park.js';

export function initSnippet(shell, { cmd = selfCommand() } = {}) {
  const dir = '${AGENT_SNOOZE_HOME:-$HOME/.agent-snooze}';
  switch (shell) {
    case 'zsh':
      return `# agent-snooze: show the wake prompt in terminals with a snoozed agent session
_agent_snooze_dir="${dir}"
_agent_snooze_tty=$(tty 2>/dev/null) && _agent_snooze_key=\${_agent_snooze_tty#/dev/} && _agent_snooze_key=\${_agent_snooze_key//\\//_}
[[ -n $_agent_snooze_key ]] && mkdir -p "$_agent_snooze_dir/hooks" && print -r -- "$$ v2" >| "$_agent_snooze_dir/hooks/$_agent_snooze_key"
_agent_snooze_precmd() {
  [[ -n $_agent_snooze_key ]] || return 0
  local m="$_agent_snooze_dir/hooks/$_agent_snooze_key.parked" p r
  [[ -f $m ]] || { _agent_snooze_ask=; return 0; }
  read -r p r < "$m"
  [[ $p == $$ && -n $r ]] || return 0
  if [[ -n $_agent_snooze_ask ]]; then _agent_snooze_ask=; rm -f "$m"; ${cmd} wake --dismiss --session "$r" >/dev/null 2>&1; return 0; fi
  _agent_snooze_ask=1
  eval "$(${cmd} wake --emit --lazy --session "$r")"
  _agent_snooze_ask=
  return 0
}
autoload -Uz add-zsh-hook && add-zsh-hook precmd _agent_snooze_precmd
`;
    case 'bash':
      return `# agent-snooze: show the wake prompt in terminals with a snoozed agent session
_agent_snooze_dir="${dir}"
_agent_snooze_tty=$(tty 2>/dev/null) && _agent_snooze_key=\${_agent_snooze_tty#/dev/} && _agent_snooze_key=\${_agent_snooze_key//\\//_}
[ -n "$_agent_snooze_key" ] && mkdir -p "$_agent_snooze_dir/hooks" && echo "$$ v2" > "$_agent_snooze_dir/hooks/$_agent_snooze_key"
_agent_snooze_precmd() {
  [ -n "$_agent_snooze_key" ] || return 0
  local m="$_agent_snooze_dir/hooks/$_agent_snooze_key.parked" p r
  [ -f "$m" ] || { _agent_snooze_ask=; return 0; }
  read -r p r < "$m"
  [ "$p" = "$$" ] && [ -n "$r" ] || return 0
  if [ -n "$_agent_snooze_ask" ]; then _agent_snooze_ask=; rm -f "$m"; ${cmd} wake --dismiss --session "$r" >/dev/null 2>&1; return 0; fi
  _agent_snooze_ask=1
  eval "$(${cmd} wake --emit --lazy --session "$r")"
  _agent_snooze_ask=
  return 0
}
case ";$PROMPT_COMMAND;" in *";_agent_snooze_precmd;"*) ;; *) PROMPT_COMMAND="_agent_snooze_precmd\${PROMPT_COMMAND:+;$PROMPT_COMMAND}";; esac
`;
    case 'fish':
      return `# agent-snooze: show the wake prompt in terminals with a snoozed agent session
set -g _agent_snooze_dir (set -q AGENT_SNOOZE_HOME; and echo $AGENT_SNOOZE_HOME; or echo $HOME/.agent-snooze)
set -g _agent_snooze_tty (tty 2>/dev/null)
set -g _agent_snooze_key (string replace -r '^/dev/' '' -- $_agent_snooze_tty | string replace -a / _)
if test -n "$_agent_snooze_key"; and test "$_agent_snooze_key" != "not a tty"
  mkdir -p $_agent_snooze_dir/hooks; and echo "$fish_pid v2" > $_agent_snooze_dir/hooks/$_agent_snooze_key
end
function _agent_snooze_precmd --on-event fish_prompt
  test -n "$_agent_snooze_key"; or return 0
  set -l m $_agent_snooze_dir/hooks/$_agent_snooze_key.parked
  if not test -f $m
    set -g _agent_snooze_ask ""; return 0
  end
  read -l p r < $m
  test "$p" = "$fish_pid"; and test -n "$r"; or return 0
  if set -q _agent_snooze_ask; and test -n "$_agent_snooze_ask"
    set -g _agent_snooze_ask ""; rm -f $m; ${cmd} wake --dismiss --session $r >/dev/null 2>&1; return 0
  end
  set -g _agent_snooze_ask 1
  eval (${cmd} wake --emit --lazy --shell fish --session $r)
  set -g _agent_snooze_ask ""
end
`;
    default:
      return null;
  }
}
