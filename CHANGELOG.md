# Changelog

## 0.3.1

- cmux is opt-in again (`AGENT_SNOOZE_EXPERIMENTAL_CMUX=1`): in a live test 0.3.0 matched a session to the wrong cmux tab. Fix in progress.

## 0.3.0

- cmux is on by default (verified live: snooze, no relaunch, 💤 tab name, Enter resumes the same session). Opt out with `AGENT_SNOOZE_DISABLE_CMUX=1`; `AGENT_SNOOZE_EXPERIMENTAL_CMUX` is gone. Run from a cmux tab: from anywhere else cmux refuses the connection, so agent-snooze logs one hint and uses the TTY message.
- `repark` for cmux: after a cmux restart surface ids and ttys change. Parked tabs are matched by tab name (customTitle, any leading 💤 ignored) plus cwd, then cwd + label. Two tabs with the same name and folder are skipped, never guessed; a reused surface id with another name is not taken. The 0.2.4 plain-shell safety check applies before typing; the wait line renames the tab to `💤 <name>`; the record gets the new surface and tty. cmux panes now carry the shell pid, tab name and cwd.
- `repark --session <id>` limits the run to one parked session.
- New `test/live-cmux-repark.sh` (snooze a throwaway claude, simulate the restart, repark, Enter resumes the same session).

## 0.2.4

- Safety fix (all terminals): the 💤 line was typed as soon as the pane looked like a shell. cmux restarted Claude in a tab it had restored (`claude --resume`, under a second after the SIGTERM) and the line was typed into the running Claude as a chat message. Now the tab must be at a plain shell with no agent on its tty (fresh `ps -t`: any `claude`/`codex`, an agent-like program in the foreground, or a shell whose argv is starting one) for 1.5 s in a row, checked again right before typing. If an agent shows up, nothing is typed: `ABORT-PARK`, the parked record is removed and the run prints a hint. `repark` follows the same rule.
- cmux: before the SIGTERM, `cmux surface resume clear` on the tab so cmux does not restart the agent. `send`/`send-key` pin `--workspace` when the tree gives one.
- New `test/live-cmux-real.sh`: real claude in a throwaway cmux workspace; checks no relaunch, binding cleared, 💤 name + message, Enter resumes the same session, name restored.

## 0.2.3

- cmux: rename the tab the session runs in (`--surface $CMUX_SURFACE_ID`). Without it cmux renamed the focused tab instead.

## 0.2.2

- cmux: a tab you named (e.g. "DD") now reads `💤 DD` while asleep and `DD` again after Enter. cmux ignores OSC titles on renamed tabs, so the wait line runs `cmux rename-tab` itself (inside the tab, quiet, never fails the line; only when `CMUX_SURFACE_ID` is set). The name is read from cmux's saved session file by tty.
- Label order: terminal tab name, then Claude's `/rename` name (from the transcript), then the old label.
- New `test/live-cmux-title.sh`: runs inside a cmux tab, no real claude needed.

## 0.2.1

- Fix: terminals that name the tab after the running command (cmux, Ghostty, zsh/bash preexec titles) showed the whole typed wait line. The line now sets the tab title (OSC 0 and 2) to `💤 <label> (<agent>)` right after the screen clear, and puts the plain label back after Enter (the agent sets its own after that). Control characters are stripped from the title. Applies to zsh, bash, fish, the shell hook and repark.

## 0.2.0 (unreleased)

- Parked records are keyed by session: `~/.agent-snooze/parked/<agent>-<sessionId>.json`. 0.1 tty-keyed records migrate on read. A tty is only trusted for records from the current boot.
- `agent-snooze parked [--json]` (alias `list`) and `agent-snooze is-parked <sessionId>` for tools.
- `agent-snooze repark [--apply]`: after a reboot, type the 💤 prompt again into matching tabs at a plain shell.
- The typed prompt and the shell hook wake by session id (`wake --session`), so they work on any tty. Old 0.1 prompts still wake by tty.
- Waking clears the record; so does seeing the session running again.
- Fair busy check: when the agent says it is idle, CPU counts only if 3 fresh samples over ~3 s are all above 20%.
- Tab title gets a 💤 prefix in tmux and Herdr (single-pane tabs), restored on wake.
- `agent-snooze schedule on|off|status`: daily run at 10:00 via a macOS LaunchAgent; Linux gets a cron line.
- Shell hook v2: re-run `agent-snooze init` in new shells (old hooked shells fall back to typing the prompt).

## 0.1.0 (unreleased)

First version.

- Finds idle Claude Code and Codex CLI sessions; idle time comes from the newest message in the transcript.
- Skips busy sessions and the session running agent-snooze; dry run by default, `--apply` to act, `--only` to target one.
- Closes with SIGTERM and waits up to 60 seconds; never SIGKILL, never deletes transcripts.
- Parks the tab on a 💤 prompt that waits in the shell (about 1 MB); Enter resumes the same conversation.
- Terminal connectors: tmux, Herdr, iTerm2, Terminal.app, Kitty, WezTerm. cmux is experimental and off by default.
- Fallback for any other terminal: a 💤 message plus `agent-snooze wake`.
- Shell hook for zsh, bash and fish (`agent-snooze init`).
- Sleeping tabs call `agent-snooze` from PATH when installed globally; a run from the npx cache warns and recommends `npm i -g agent-snooze`.
