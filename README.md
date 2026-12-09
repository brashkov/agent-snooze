<p align="center">
  <img src="assets/logo.png" alt="agent-snooze logo" width="140">
</p>

<h1 align="center">agent-snooze</h1>

**Your AI agents never close. Your RAM pays for it.**

I had 51 Claude Code sessions open across my terminals.
30 of them hadn't been touched in 6 days.
Together they were sitting on 6 GB of RAM, doing nothing.

Closing them felt risky: what if I needed that conversation tomorrow?

So I built agent-snooze. One command puts idle sessions to sleep.
The tab stays open, showing a 💤. Press Enter, and you're back
in the same conversation, right where you left off.

- 💤 **Idle 3+ days? Snoozed.** Busy? Never touched.
- 🔁 **Enter brings back the exact same conversation.** Nothing is deleted.
- 🪶 **A sleeping tab costs ~1 MB** instead of ~200 MB.

Works with **Claude Code** and **Codex CLI**, in tmux, iTerm2, Terminal.app, Kitty, WezTerm and Herdr.

## Quick start

Needs Node.js 20 or newer. Tested on macOS.

```sh
npm i -g agent-snooze

agent-snooze               # dry run: lists what it would snooze, changes nothing
agent-snooze --apply       # snooze sessions idle for 3+ days
```

Later, go back to a sleeping tab:

```
💤 api refactor (claude) is asleep (idle 4d). Press Enter to resume.
```

Press **Enter**. The agent starts again with `claude --resume <id>` (or `codex resume <id>`) in the same folder.

If your terminal is not supported, the tab shows a 💤 message instead. Run this in that tab:

```sh
agent-snooze wake
```

You can try it without installing (`npx agent-snooze`), but install it globally before `--apply`: sleeping tabs call agent-snooze back later, and the npx cache can be cleaned by then. The tool warns you about this.

## How it works

A dry run (the default) shows what would happen:

```
$ agent-snooze
DRY WOULD-SNOOZE claude pid 48121 3f9c2a1e [tmux %4 "api:0.1"] idle 4.2d mem 190MB park=tmux
DRY WOULD-SNOOZE codex pid 51210 7d3e9b02 [iterm2 /dev/ttys012 "web"] idle 6.0d mem 175MB park=iterm2
DRY SKIP claude pid 50733 9a01bc7d [kitty 3 "docs"] idle 0.1d: active (idle 0.1d < 3d)
DRY dry run: 2 of 3 would be snoozed (add --apply)
```


```
 find sessions          check idle             skip busy
 (claude, codex)  --->  newest message   --->  working, running a
 pid, session id,       in the transcript      command, using CPU,
 tab                    older than --days      or the tab you are in
                                                     |
                                                     v
 Enter in the tab  <--- park the tab      <---  close gracefully
 resumes the same       💤 prompt waits         SIGTERM, wait up
 conversation           in the shell           to 60 s for exit
```

1. **Find.** Read the process list, match each agent process to its session id (Claude's session files, Codex's open rollout file) and to the terminal tab that owns it.
2. **Check idle.** Idle time is the timestamp of the newest message in the session transcript. File modification times are not used: they change for unrelated reasons.
3. **Skip busy.** A session is left alone if the agent reports a turn in progress, a shell command is running under it, it is using CPU (see [the busy rule](#the-busy-rule)), or it is the session that started agent-snooze.
4. **Close gracefully.** Send SIGTERM, the same signal as closing the tab, and wait up to 60 seconds for a clean exit. Never SIGKILL.
5. **Park the tab.** Type a small line into the tab's shell that prints the 💤 message and waits with `read`. Only the shell stays in memory, about 1 MB. In tmux and Herdr the tab title also gets a 💤 prefix (single-pane tabs only), restored on wake.
6. **Resume.** Enter runs the agent's own resume command in the original folder. The conversation, history and context are the agent's own files, untouched.

Every action is logged to `~/.agent-snooze/agent-snooze.log`. Each parked session is one file, `~/.agent-snooze/parked/<agent>-<sessionId>.json` (records from 0.1, keyed by tty, are migrated on first read).

### The busy rule

`ps` CPU is a decaying average and jumps around: one session idle for 20 days read 4%, 3%, 42%, 4%, 2% in a row. So:

- **The agent says it is idle** (Claude's session file says `idle`; Codex has no open turn): CPU is ignored unless it is sustained. If `ps` shows more than 20%, agent-snooze takes 3 fresh samples one second apart, and the session counts as busy only if **all three** are above 20%.
- **No idle status from the agent:** any `ps` reading above 5% counts as busy, as before.
- The other busy signals always win: the agent reports a turn in progress, a shell command runs under it, or the terminal reports it working.

### After a reboot

Every tty number changes on reboot, and the 💤 prompts are gone with the old shells. The parked records survive, because they are keyed by session, not by tty. When your terminal restores its tabs as plain shells, run:

```
agent-snooze repark            # dry run: which tab gets which session
agent-snooze repark --apply    # type the 💤 prompt into those tabs again
```

A record matches a tab by connector pane id first (only if the tab's folder is the session's folder), then by folder + tab name. Two equally good tabs: it skips rather than guess. A tab is used only if it sits at a plain shell, and a tab that already shows the prompt is left alone (`--force` overrides that check).

Tools that restore tabs themselves can ask:

```
agent-snooze parked --json         # JSON array of parked sessions
agent-snooze is-parked <sessionId> # exit 0 if parked, 1 if not
```

Each entry of `parked --json` has `agent`, `sessionId`, `cwd`, `label`, `connector`, `paneId`, `paneLabel`, `tty`, `parkedAt`, `reparkedAt`, `idleDays`, `method` and `resume` (`{ argv, cwd }`). A record disappears when the session wakes: Enter at the prompt, `agent-snooze wake`, or agent-snooze seeing the session running again on its next run.

## Safety

- **Dry run by default.** Nothing changes without `--apply`.
- **Never the calling session.** The agent session that runs agent-snooze, and anything in the same tab, is always skipped.
- **Busy sessions are skipped**, and each one is checked again right before it is closed.
- **Nothing is deleted.** Transcripts stay where the agent keeps them. agent-snooze only closes the process and remembers how to resume it.
- **`--only`** limits a run to one pid, pane id or session id prefix.
- If a process does not exit within 60 seconds, it is left alone and the failure is logged.

## Supported agents and terminals

| Agent | Status |
|---|---|
| Claude Code | Full |
| Codex CLI | Full |
| Gemini CLI | Planned |

| Terminal | Status | Notes |
|---|---|---|
| tmux | Full | |
| Herdr | Full | |
| iTerm2 | Full | macOS asks once for Automation permission |
| Terminal.app | Full | macOS asks once for Automation permission |
| Kitty | Full | Needs remote control, see below |
| WezTerm | Full | Uses the running GUI's socket |
| cmux | Full | Run from a cmux tab. Tab shows `💤 <name>`, Enter resumes. After a cmux restart, sleeping tabs come back empty: run `agent-snooze wake` and pick from the list. (cmux's native hibernate is opt-in: `AGENT_SNOOZE_CMUX_HIBERNATE=1`) |
| Anything else | Fallback | 💤 message in the tab, then run `agent-snooze wake` |

"Full" means the 💤 prompt appears in the tab by itself and Enter resumes.

**Safety rule for every terminal.** agent-snooze types the 💤 line only into a tab that sits at a plain shell, with no `claude`/`codex` (or other agent) process on its tty, for 1.5 seconds in a row, and it types right after the last check. If the terminal starts the agent again by itself, nothing is typed: the run logs `ABORT-PARK`, drops the parked record and tells you why.

**cmux notes.** With a cmux that has `cmux agent hibernate`, agent-snooze does not close cmux agents itself. For each idle session in a cmux tab it asks cmux to hibernate that one tab (`cmux agent hibernate <tab id> --json`). cmux then does the rest: it stops the agent, swaps the tab for a light placeholder with a **Resume** button, and resumes the same conversation by itself when you open the tab again. What you see: the tab stays in its place, shows cmux's placeholder instead of a 💤 line, and comes back when you click it. The dry run says `WOULD-HIBERNATE (cmux native)`, the log `HIBERNATED (cmux native)`, and `agent-snooze parked` lists it `via cmux-hibernate`. `agent-snooze wake --session <id>` (or the pick-list) asks cmux to wake that tab in place; the record clears once the agent runs again.

cmux runs its own checks and can say no: **tabs visible on screen are skipped by cmux** (switch to another tab or workspace first), as are busy agents, tabs with typed but unsent input, agents with background work, or agents cmux cannot resume. agent-snooze then logs `SKIP: cmux refused hibernate: <reason>` and leaves the agent running; it never falls back to killing it.

**Which tab is which** comes only from the processes themselves: each process in a cmux tab carries that tab's `CMUX_SURFACE_ID`. The ttys cmux reports (tree, saved session file) can be stale after a cmux relaunch and are never used to pick a tab. agent-snooze re-checks that the tab is the session's own before asking cmux anything; on doubt it skips the session. Run agent-snooze from a cmux tab: cmux only accepts commands from its own tabs. From anywhere else (cron, another terminal) cmux sessions are skipped with a hint.

**Older cmux (no `agent hibernate`, e.g. 0.64):** the classic path. agent-snooze runs `cmux surface resume clear` for the tab (so cmux does not restart the agent), closes the agent, and types the 💤 line (tab renamed `💤 <name>`); Enter resumes. If cmux restarts while a tab is asleep, the tab comes back as a plain shell: run `agent-snooze wake` for a numbered pick-list. On any doubt about the tab it logs `ABORT-PARK: cannot verify cmux tab` and writes the 💤 message to the session's tty. Force this path with `AGENT_SNOOZE_CMUX_NO_HIBERNATE=1`.

**Kitty setup.** Add to `kitty.conf` and restart Kitty:

```
allow_remote_control yes
listen_on unix:/tmp/kitty-snooze.sock
```

Any socket in `/tmp` whose name starts with `kitty` is found. You can also point to one with `AGENT_SNOOZE_KITTY_SOCKET`.

## Shell hook (optional)

The hook makes every new shell check for a sleeping session on its tab and show the prompt itself. It works in any terminal, including unsupported ones. Add one line to your shell config:

```sh
# ~/.zshrc
eval "$(agent-snooze init zsh)"

# ~/.bashrc
eval "$(agent-snooze init bash)"

# ~/.config/fish/config.fish
agent-snooze init fish | source
```

The check before each prompt is a plain file test. It starts no process.

## Commands

| Command | What it does |
|---|---|
| `agent-snooze` | Dry run: list sessions and what would happen |
| `agent-snooze --apply` | Snooze idle sessions |
| `agent-snooze wake` | Resume the session parked on this terminal (`--session <id>`: that session; a cmux-hibernated one is woken by cmux in its tab). The terminal counts only when the session was parked in it after the last boot (and, in cmux, in the same tab); otherwise it shows a numbered pick-list (not interactive: prints the list, exits 1) |
| `agent-snooze parked` | Show all parked sessions and their resume commands (`--json` for tools; alias `list`) |
| `agent-snooze is-parked <sessionId>` | Exit 0 if that session is parked, else 1 |
| `agent-snooze repark [--apply]` | After a reboot: show the 💤 prompt again in matching tabs |
| `agent-snooze schedule on\|off\|status` | Daily `--apply` run at 10:00 (macOS LaunchAgent; Linux prints a cron line) |
| `agent-snooze init zsh\|bash\|fish` | Print the shell hook |

| Option | Default | Meaning |
|---|---|---|
| `--days N` | 3 | Idle threshold in days. `0` means any idle session |
| `--only X` | | One pid, pane id (tmux `%3`, Herdr `t5`) or session id prefix |
| `--apply` | off | Actually close and park |

| Environment variable | Meaning |
|---|---|
| `AGENT_SNOOZE_HOME` | State folder (default `~/.agent-snooze`) |
| `AGENT_SNOOZE_KITTY_SOCKET` | Kitty remote-control socket |
| `AGENT_SNOOZE_DISABLE_CMUX=1` | Turn the cmux connector off (on by default) |
| `AGENT_SNOOZE_CMUX_NO_HIBERNATE=1` | In cmux, use the classic close + 💤 park instead of cmux's own hibernation |
| `AGENT_SNOOZE_TMUX`, `AGENT_SNOOZE_HERDR`, `AGENT_SNOOZE_HERDR_APP` | Paths to `tmux`, `herdr-core`, `herdr-app` |

## Running it on a schedule

Optional. Run a dry run by hand first and check the list.

```
agent-snooze schedule on      # every day at 10:00: agent-snooze --apply --days 3
agent-snooze schedule status  # on/off, and the last lines of the log
agent-snooze schedule off     # remove it
```

On macOS this installs a LaunchAgent, `~/Library/LaunchAgents/dev.agent-snooze.daily.plist`, that runs the absolute node + script path (it works from launchd's bare environment) and logs to `~/.agent-snooze/daily.log`. If the Mac was asleep at 10:00, launchd runs it on wake; it does not run for a time when the Mac was off. `--days N` changes the threshold.

On Linux, `schedule on` prints a crontab line to add with `crontab -e` (cron does not catch up after sleep; use anacron or a systemd timer if you need that).

In a scheduled run, iTerm2 and Terminal.app need the Automation permission granted to `node`, and cmux is not reachable: with cmux hibernation its sessions are skipped (older cmux: fallback message).

## FAQ

**Does it lose my conversation?**
No. The agent saves every conversation to disk as it goes. agent-snooze closes the process and later runs the agent's own resume command (`claude --resume <id>`, `codex resume <id>`) on that saved conversation.

**How much RAM does a sleeping tab use?**
About 1 MB: just the shell, waiting on `read`. No Node process stays behind.

**What if I press Ctrl-C at the 💤 prompt?**
You get a normal shell. Run `agent-snooze wake` in that tab to resume later. With the shell hook, Ctrl-C dismisses the prompt for good; the conversation is still on disk, and the agent's own resume picker (`claude --resume`, `codex resume`) finds it.

**What happens after a reboot?**
The prompts are gone but the records are not. Run `agent-snooze repark` once your tabs are back (see [After a reboot](#after-a-reboot)).

**What if I closed the tab?**
The conversation is still saved. Resume it with the agent's own command, for example `claude --resume`.

**Does it work on Linux?**
The code is not macOS-specific for tmux, Kitty and WezTerm, but it has only been tested on macOS so far. Reports are welcome.

## Roadmap

- Gemini CLI adapter
- Konsole connector (Linux)
- VS Code integrated terminal

## Contributing

Issues and pull requests are welcome. Run the tests with `npm test` (Node's built-in runner, no dependencies).

Most additions are one file:

- **A new agent** goes in `src/agents/<name>.js`. It finds the agent's processes and session ids, reports the last activity time and a busy signal, and returns the resume command. The interface is documented at the top of `src/agents/index.js`; `claude.js` and `codex.js` are examples.
- **A new terminal** goes in `src/terminals/<name>.js`. It lists panes with their tty or pid, says whether a pane is back at a shell, and types a line into a pane without stealing focus. The interface is documented at the top of `src/terminals/index.js`; `tmux.js` is the simplest example.

Register the new file in the matching `index.js` and add a parser test with a fixture in `test/fixtures/`. Fixtures must use made-up names, paths and ids.

### Development

```sh
git clone https://github.com/brashkov/agent-snooze.git
cd agent-snooze
npm test
node bin/agent-snooze.js            # dry run from the checkout
```

`package.json` has `"private": true` until the first public release, so `npm publish` is blocked by design for now.

## License

MIT. See [LICENSE](LICENSE).

Not affiliated with Anthropic or OpenAI. Claude Code and Codex are their respective owners' products.
