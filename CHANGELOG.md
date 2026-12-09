# Changelog

## 0.4.1

- cmux: back to the plain 💤 snooze by default (verified live in 0.3.3). cmux's native `agent hibernate` refused real Claude sessions (`process_scope_unsafe`), so it is now opt-in with `AGENT_SNOOZE_CMUX_HIBERNATE=1`.

## 0.4.0

- cmux: agent-snooze now hands idle cmux tabs to cmux's built-in Agent Hibernation (`cmux agent hibernate <tab id> --json`) instead of closing the agent itself. cmux stops the agent, shows its placeholder with a Resume button, and resumes the same session when you open the tab. agent-snooze keeps the idle-days rule, `--only`, the dry run (`WOULD-HIBERNATE (cmux native)`), the log (`HIBERNATED (cmux native)`) and the parked list (`via cmux-hibernate`).
- If cmux refuses (tab on screen, agent busy, unsent input, background work, nothing cmux can resume...), the run logs `SKIP: cmux refused hibernate: <reason>` and leaves the agent running. It never falls back to killing it. A cmux session whose tab cannot be verified, or a run from outside cmux, is skipped too.
- `agent-snooze wake --session <id>` (and the pick-list) wakes a cmux-hibernated tab through `cmux agent wake`, in place, and clears the record once the agent runs. If the tab id is gone (cmux restarted), it says to open the tab in cmux, where it resumes on visit. `repark` never touches cmux-hibernated records.
- Older cmux without `agent hibernate` (detected from `--help`) keeps the 0.3.x close + 💤 park path. Fix there: the tab's resume binding is now cleared whatever the park method (a cmux tab with the shell hook used to keep it, so cmux could restart the agent). `AGENT_SNOOZE_CMUX_NO_HIBERNATE=1` forces the old path.
- `test/live-cmux-hibernate.sh`: live test with a real Claude in a throwaway, off-screen cmux workspace (hibernate, wake into the same session, optional restart check).

## 0.3.4

- Safer `agent-snooze wake` without `--session`. It used to pick the record by the current tty, but cmux gives tabs new ids after a restart and ttys get reused, so it could wake the wrong session. Now the tty counts only when the record was parked after the last boot (macOS: `sysctl kern.boottime`) in this same terminal: in cmux the tab's `CMUX_SURFACE_ID` must match the one the session ran in (now stored in the record), in tmux `TMUX_PANE` must match.
- Otherwise `wake` shows a numbered pick-list of sleeping sessions (agent, name, folder, idle days, id); type the number, or `q`. Not interactive: it prints the list and exits 1.
- README: after a cmux restart, run `agent-snooze wake` for the pick-list.

## 0.3.3

- cmux is on by default again. 0.3.2's tab matching (cmux tab id from each process's environment, verified before any action) passed the live test with a real Claude: right tab, no relaunch, `💤 <name>` tab title, Enter resumes the same session. Opt out with `AGENT_SNOOZE_DISABLE_CMUX=1`.
- Summary of the 0.2.1 to 0.3.2 fixes: clean `💤 <name>` tab titles instead of the typed command (0.2.1); cmux custom tab names kept as `💤 <name>` (0.2.2, 0.2.3); never type into a tab where an agent is running (0.2.4); cmux tabs matched by tab id only, never by tty (0.3.2).

## 0.3.2

- Safety fix (cmux): 0.3.0 mapped a session to the wrong cmux tab. cmux's saved session file and `cmux tree --json` keep the tty a tab had before a cmux relaunch; ttys are reused, so a new tab on ttys050 matched a restored tab saved as ttys050 (really on ttys041). agent-snooze then cleared that tab's resume binding and typed the wait line into the claude running there (the 0.2.4 plain-shell check looked at the session's own tty, not the tab it typed into).
- cmux tabs are now identified only from live process data: the `CMUX_SURFACE_ID` in each process's environment (`ps axeww`); a tab shell joins its surface as the same-tty ancestor of a process that shows the id. Names come from the tree / saved file by surface UUID only, never by tty. A surface id on two ttys, or two surfaces on one tty, is never a pane. Commands target the surface UUID.
- Hard verification before any cmux action (clear binding, type): the surface must live on exactly the pane's tty, no other surface may claim it, the session's process must carry that surface id, and before typing no agent may run on that tab. Any doubt: `ABORT-PARK: cannot verify cmux tab`, nothing done to the tab, tty message instead. The typing gate (all terminals) now checks the tty of the tab it types into.
- Known limit: a restored cmux tab with only a plain shell cannot be proven, so `repark` skips it.
- Live tests (`test/live-cmux-real.sh`, `test/live-cmux-repark.sh`): the tab reports its own surface id, the claude must carry it, and the dry run must name exactly that surface + name before `--apply`; otherwise the script stops. cmux stays opt-in (`AGENT_SNOOZE_EXPERIMENTAL_CMUX=1`) until they pass.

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
