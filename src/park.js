// Parked state: one record per session in <state>/parked/<agent>-<sessionId>.json (see state.js).
// Three ways to show the wake prompt, best first:
//   1. hook: the shell has `agent-snooze init` loaded; its next prompt runs `agent-snooze wake`
//   2. connector: type the wake command into the pane (Herdr, tmux, ...)
//   3. tty: write a 💤 message to the tty; the user runs `agent-snooze wake`
import fs from 'node:fs';
import path from 'node:path';
import { hooksDir, SHELL_WAIT_MS } from './config.js';
import { ttyKey, writeToTty } from './tty.js';
import { ancestors, alive, sleepMs, waitFor } from './proc.js';
import { closeProcess } from './close.js';
import { connectorFor } from './terminals/index.js';
import { selfCommand } from './invoke.js';
import { cmuxTabName, claudeRenameName, pickLabel } from './names.js';
import { findTranscript } from './agents/claude.js';
import { writeParked, removeParked, recordKey, hookParkedFile } from './state.js';

export { writeParked, removeParked, listParked, findParked, findByTty, parkedFile, recordKey } from './state.js';
export { BIN, selfCommand } from './invoke.js';
export const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
/** Single-quote for fish: inside '...' only \\ and \' are special. */
export const fishQ = (s) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, `\\'`)}'`;

/** Old Node-prompt line. Kept for reference only: tabs parked by older versions have it typed already. */
export const wakeCommandLine = () => `eval "$(${selfCommand()} wake --emit)"`;

const SHELL_NAMES = new Set(['zsh', 'bash', 'fish', 'sh', 'dash', 'ksh']);
/** 'fish' or 'posix' (zsh/bash/sh). The tab's shell: the pane's shell pid, else the agent's nearest shell ancestor, else bash. */
export function shellKind(session, pane, procs) {
  const pick = (name) => (SHELL_NAMES.has(name) ? (name === 'fish' ? 'fish' : 'posix') : null);
  const direct = pane?.shellPid && procs?.get(pane.shellPid);
  if (direct && pick(direct.name)) return pick(direct.name);
  if (procs && session?.pid) {
    for (const pid of ancestors(procs, session.pid)) {
      if (pid === session.pid) continue;
      const k = pick(procs.get(pid)?.name);
      if (k) return k;
    }
  }
  return 'posix';
}

/** The 💤 text, one line: control characters (newline, escape) become spaces. */
export function sleepText(rec) {
  const clean = (v) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return `💤 ${clean(rec.label)} (${clean(rec.agent)}) is asleep (idle ${clean(rec.idleDays)}d). Press Enter to resume.`;
}

const cleanTitle = (v) => String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
/** Tab title while asleep, and the plain one after waking. Control characters stripped (they would end the OSC early). */
export const sleepTitle = (rec) => `💤 ${cleanTitle(rec.label)} (${cleanTitle(rec.agent)})`;
export const plainTitle = (rec) => cleanTitle(rec.label);

/**
 * The line typed into a sleeping tab (or run by the shell hook). The shell does the waiting with builtins only
 * (printf + read), so no Node process sits in RAM; Node starts after Enter to hand back the resume command.
 * The text is computed now and embedded, quoted for the target shell.
 */
export function wakeTypedLine(rec, kind = 'posix', cmd = selfCommand()) {
  // One printf: clear the screen (hides the typed command), set the tab title (OSC 0 sets icon + window title,
  // OSC 2 the window title; it runs after the shell's preexec title, so it wins over the command-name title),
  // then show the message. After Enter, the title goes back to the plain label (the agent sets its own after that).
  const clear = '\\033[H\\033[2J\\033[3J\\033]0;%s\\007\\033]2;%s\\007%s\\n';
  const back = '\\033]0;%s\\007\\033]2;%s\\007';
  const sess = rec.agent && rec.sessionId ? ` --session ${safeArg(recordKey(rec), kind)}` : '';
  const quote = kind === 'fish' ? fishQ : q;
  const title = quote(sleepTitle(rec));
  const plain = quote(plainTitle(rec));
  const head = `printf '${clear}' ${title} ${title} ${quote(sleepText(rec))}`;
  const restore = `printf '${back}' ${plain} ${plain}`;
  // cmux ignores OSC titles on a tab the user named, so rename it through cmux itself (it runs inside the tab).
  const [setTab, backTab] = rec.tabName ? [cmuxRename(`💤 ${cleanTitle(rec.tabName)}`, kind), cmuxRename(cleanTitle(rec.tabName), kind)] : ['', ''];
  if (kind === 'fish') {
    return `${head}; ${setTab}read -l _snooze; ${restore}; ${backTab}eval (${cmd} wake --emit --now${sess} --shell fish)`;
  }
  return `${head}; ${setTab}read -r _; ${restore}; ${backTab}eval "$(${cmd} wake --emit --now${sess})"`;
}
export const CMUX_APP_BIN = '/Applications/cmux.app/Contents/Resources/bin/cmux';
/** Statement + "; " that renames the cmux tab we run in (explicit --surface: without it cmux renames the FOCUSED tab). Quiet, never fails the line, does nothing outside cmux. */
function cmuxRename(title, kind) {
  const t = kind === 'fish' ? fishQ(title) : q(title);
  const app = kind === 'fish' ? fishQ(CMUX_APP_BIN) : q(CMUX_APP_BIN);
  return kind === 'fish'
    ? `if test -n "$CMUX_SURFACE_ID"; begin; cmux rename-tab --surface "$CMUX_SURFACE_ID" ${t}; or ${app} rename-tab --surface "$CMUX_SURFACE_ID" ${t}; end >/dev/null 2>&1; end; `
    : `if [ -n "$CMUX_SURFACE_ID" ]; then { cmux rename-tab --surface "$CMUX_SURFACE_ID" ${t} || ${app} rename-tab --surface "$CMUX_SURFACE_ID" ${t}; } >/dev/null 2>&1; fi; `;
}
/** Bare when it is plainly safe (session ids are uuids), else quoted. */
const safeArg = (s, kind) => (/^[\w.-]+$/.test(s) ? s : kind === 'fish' ? fishQ(s) : q(s));

/**
 * The hooked shell that owns this session's tty: marker pid alive, same tty, and a parent of the agent.
 * Only shells running the v2 snippet (marker "<pid> v2") count: older snippets look for tty-keyed records.
 */
export function hookShellFor(session, procs, env) {
  const key = ttyKey(session.tty);
  if (!key) return null;
  let pid;
  try {
    const [p, ver] = fs.readFileSync(path.join(hooksDir(env), key), 'utf8').trim().split(/\s+/);
    if (ver !== 'v2') return null;
    pid = Number(p);
  } catch { return null; }
  const row = procs.get(pid);
  if (!row || row.tty !== session.tty) return null;
  return ancestors(procs, session.pid).has(pid) ? pid : null;
}

export function parkMethod(session, pane, procs, env) {
  if (hookShellFor(session, procs, env)) return 'hook';
  if (pane && connectorFor(pane)?.canType) return pane.connector;
  return 'tty';
}

function ttyMessage(rec) {
  return `\r\n\x1b[1m💤 ${rec.label} is asleep (idle ${rec.idleDays}d).\x1b[0m Run \x1b[1magent-snooze wake\x1b[0m to resume it.\r\n`;
}

/** Put a 💤 mark on the pane's tab title if the connector can. Returns the mark to store, or null. Never throws. */
export function markPane(pane, rec, ctx, log) {
  const conn = connectorFor(pane);
  if (!conn?.mark) return null;
  try { return conn.mark(pane, rec, ctx) || null; } catch (e) { log?.(`WARN tab mark failed: ${e.message}`); return null; }
}
/** Undo markPane (only if the title still shows our mark). Never throws. */
export function unmarkPane(rec, ctx) {
  if (!rec?.mark || !rec.pane) return;
  const conn = connectorFor(rec.pane);
  try { conn?.unmark?.(rec.pane, rec.mark, ctx); } catch { /* best effort */ }
}

/**
 * Snooze one evaluated candidate. Returns { ok, how, method, ms, freedMb } and logs every step.
 */
export function snooze(c, { procs, env = process.env, log, run, timeoutMs }) {
  const { session, pane, adapter } = c;
  const tag = `${session.agent} pid ${session.pid} ${session.sessionId.slice(0, 8)}${pane ? ` [${pane.connector} ${pane.id}]` : ''}`;

  // Re-check right before acting.
  if (!alive(session.pid)) { log(`ABORT ${tag}: process already gone`); return { ok: false }; }
  const changed = adapter.recheck?.(session);
  if (changed) { log(`ABORT ${tag}: ${changed}`); return { ok: false }; }

  const method = parkMethod(session, pane, procs, env);
  const resume = adapter.resumeCommand(session);
  const renameName = session.name || (session.agent === 'claude' && session.home
    ? claudeRenameName(findTranscript(session.home, session.sessionId)) : null);
  const { label, tabName } = pickLabel({
    tabName: cmuxTabName(session.tty, env), renameName, fallback: pane?.label || session.sessionId.slice(0, 8),
  });
  let rec = {
    v: 2, agent: session.agent, sessionId: session.sessionId, cwd: resume.cwd, resume,
    label, tabName,
    idleDays: Math.round(c.idle ?? 0), pid: session.pid, tty: session.tty,
    pane: pane ? { connector: pane.connector, id: pane.id, label: pane.label ?? null, shellPid: pane.shellPid ?? null } : null,
    method, mark: null, parkedAt: new Date().toISOString(),
  };
  // Written before closing, so a hooked shell finds it on its very next prompt.
  rec = writeParked(rec, env);
  const hookMarker = method === 'hook' ? hookParkedFile(session.tty, env) : null;
  if (hookMarker) fs.writeFileSync(hookMarker, `${hookShellFor(session, procs, env)} ${recordKey(rec)}\n`);

  const closed = closeProcess(session.pid, { timeoutMs });
  if (!closed.ok) {
    removeParked(rec, env);
    log(`FAIL ${tag}: still alive ${Math.round(closed.ms / 1000)}s after SIGTERM; left alone`);
    return { ok: false };
  }
  const slow = closed.ms > 5000 ? ` (slow exit ${Math.round(closed.ms / 1000)}s)` : '';

  let shown = method;
  const ctx = { run, env };
  if (method !== 'hook' && method !== 'tty') {
    const conn = connectorFor(pane);
    if (waitFor(() => conn.atShell(pane, ctx), SHELL_WAIT_MS)) {
      sleepMs(700); // let the shell draw its prompt
      const t = conn.typeLine(pane, wakeTypedLine(rec, shellKind(session, pane, procs)), ctx);
      if (!t.ok) { log(`WARN ${tag}: typing wake command failed (${t.error}); using tty message`); shown = 'tty'; }
    } else {
      log(`WARN ${tag}: pane not back at a shell after ${SHELL_WAIT_MS / 1000}s; using tty message`);
      shown = 'tty';
    }
  }
  if (shown === 'tty' && !writeToTty(session.tty, ttyMessage(rec))) log(`WARN ${tag}: could not write to ${session.tty}`);
  const mark = pane ? markPane(pane, rec, ctx, log) : null;
  if (shown !== method || mark) rec = writeParked({ ...rec, method: shown, mark }, env);

  log(`SNOOZED ${tag} via SIGTERM${slow}, parked=${shown}${mark ? ', tab marked 💤' : ''}, freed ~${c.memMb}MB, idle ${(c.idle ?? 0).toFixed(1)}d`);
  return { ok: true, method: shown, ms: closed.ms, freedMb: c.memMb };
}
