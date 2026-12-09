// Parked state: one record per session in <state>/parked/<agent>-<sessionId>.json (see state.js).
// Three ways to show the wake prompt, best first:
//   1. hook: the shell has `agent-snooze init` loaded; its next prompt runs `agent-snooze wake`
//   2. connector: type the wake command into the pane (Herdr, tmux, ...)
//   3. tty: write a 💤 message to the tty; the user runs `agent-snooze wake`
import fs from 'node:fs';
import path from 'node:path';
import { hooksDir, SHELL_WAIT_MS, TYPE_STABLE_MS, SHELLS } from './config.js';
import { ttyKey, writeToTty, normTty } from './tty.js';
import { ancestors, alive, sleepMs, run as defaultRun } from './proc.js';
import { closeProcess } from './close.js';
import { connectorFor } from './terminals/index.js';
import { selfCommand } from './invoke.js';
import { claudeRenameName, pickLabel } from './names.js';
import { findTranscript } from './agents/claude.js';
import { surfaceOfPid, hibernateSupport, insideCmux, verifyPane } from './terminals/cmux.js';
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

export function parkMethod(session, pane, procs, env, connector = connectorFor) {
  if (hookShellFor(session, procs, env)) return 'hook';
  if (pane && connector(pane)?.canType) return pane.connector;
  return 'tty';
}

// ---------- typing gate (all connectors) ----------
// Typed text lands in whatever runs in the tab. If the terminal restarted the agent by itself (cmux does this for
// tabs it restored), the wait line would become a prompt to the agent. So before typing, the tab must be at a plain
// shell with no agent on its tty, continuously for TYPE_STABLE_MS, and we type right after the last check.

/** Agent programs: anywhere on the tty they mean "an agent is back". */
const AGENT_ANYWHERE = /^(claude|codex)$/i;
/** In the foreground they are an agent too (npm installs run as node; other agent CLIs). */
const AGENT_FOREGROUND = /^(claude|codex|node|bun|deno|gemini|cursor-agent|opencode|amp|droid|copilot|qodercli|kiro-cli|grok|kimi)$/i;
/** A foreground shell whose argv names an agent is starting one (cmux's resume script, `zsh -lic 'claude --resume'`). */
const AGENT_ARGV = /(^|[\s/'"=])(claude|codex)([\s'"]|$|-[\w-]*\.(zsh|sh|bash))/i;

/**
 * What runs on this tty right now (fresh ps). Pure apart from `run`.
 * @returns {{state: 'ready'|'agent'|'busy'|'unknown', why: string}}
 */
export function ttyState(tty, { run = defaultRun, killedPid = null, isAlive = alive } = {}) {
  if (killedPid && isAlive(killedPid)) return { state: 'agent', why: `pid ${killedPid} is still alive` };
  const dev = normTty(tty);
  if (!dev) return { state: 'unknown', why: 'no tty to check' };
  const t = dev.slice(5);
  const a = run('ps', ['-t', t, '-o', 'pid=,stat=,comm=']);
  if (!a.ok) return { state: 'unknown', why: 'ps found nothing on the tty' };
  const b = run('ps', ['-t', t, '-o', 'pid=,args=']);
  const argv = new Map();
  for (const l of String(b.stdout || '').split('\n')) { const m = /^\s*(\d+)\s+(.*)$/.exec(l); if (m) argv.set(Number(m[1]), m[2]); }
  const rows = [];
  for (const l of String(a.stdout).split('\n')) {
    const m = /^\s*(\d+)\s+(\S+)\s+(.+)$/.exec(l);
    if (m) rows.push({ pid: Number(m[1]), fg: m[2].includes('+'), name: path.basename(m[3].trim()).replace(/^-/, '') });
  }
  const agent = rows.find((r) => AGENT_ANYWHERE.test(r.name));
  if (agent) return { state: 'agent', why: `${agent.name} pid ${agent.pid} is running in the tab` };
  const fg = rows.filter((r) => r.fg);
  if (!fg.length) return { state: 'busy', why: 'no foreground process' };
  for (const r of fg) {
    if (SHELLS.includes(r.name)) continue;
    return AGENT_FOREGROUND.test(r.name)
      ? { state: 'agent', why: `${r.name} pid ${r.pid} is in the foreground` }
      : { state: 'busy', why: `${r.name} is in the foreground` };
  }
  const starting = fg.find((r) => AGENT_ARGV.test(argv.get(r.pid) || ''));
  if (starting) return { state: 'busy', why: `shell is starting an agent: ${(argv.get(starting.pid) || '').slice(0, 80)}` };
  return { state: 'ready', why: 'plain shell' };
}

/**
 * Poll `check` until it says ready for `stableMs` in a row (returns right after that last check, so the caller types
 * at once), it says agent (returns at once), or `waitMs` passes. Pure: clock and sleep injected.
 */
export function typeGate({ check, waitMs = SHELL_WAIT_MS, stableMs = TYPE_STABLE_MS, stepMs = 250, sleep = sleepMs, now = Date.now }) {
  const end = now() + waitMs + stableMs;
  let since = null, last = { state: 'unknown', why: 'not checked' };
  for (;;) {
    last = check();
    if (last.state === 'agent') return last;
    if (last.state === 'ready') {
      if (since === null) since = now();
      if (now() - since >= stableMs) return last;
    } else since = null;
    if (now() >= end) return { state: 'timeout', why: last.why };
    sleep(stepMs);
  }
}

/** One gate check for a pane: plain shell by ps on the tty of the tab we TYPE INTO (pane.tty, never one derived from the session) AND by the connector. */
export function paneCheck(conn, pane, tty, ctx, { killedPid = null, isAlive = alive } = {}) {
  return () => {
    const s = ttyState(tty, { run: ctx.run, killedPid, isAlive });
    if (s.state !== 'ready') return s;
    return conn.atShell(pane, ctx) ? s : { state: 'busy', why: `${conn.name} says the tab is not at a shell` };
  };
}

export const RELAUNCH_HINT = 'The terminal started the agent again by itself, so nothing was typed into it. '
  + 'Turn off its agent auto-restart for that tab (cmux: Settings > Terminal > Resume Agent Sessions on Reopen), then try again.';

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

// ---------- cmux native hibernation (0.4.0) ----------
export const HIBERNATE_METHOD = 'cmux-hibernate';

/**
 * How a session in a cmux tab is handled, when this cmux has `agent hibernate`:
 *   null                         not a cmux tab, or an old cmux: the classic kill + park path
 *   { mode: 'hibernate' }        verified cmux tab: cmux hibernates it natively
 *   { mode: 'skip', why }        runs in cmux but the tab cannot be proven / reached: never killed
 * A session whose pane belongs to another connector (tmux started from a cmux tab) keeps that connector.
 */
export function cmuxPlan(session, pane, { run = defaultRun, env = process.env } = {}) {
  if (pane && pane.connector !== 'cmux') return null;
  let surf = pane?.id || null;
  if (!surf) { try { surf = surfaceOfPid(session.pid, { run, env }); } catch { surf = null; } }
  if (!surf) return null;
  if (!hibernateSupport({ run, env })) return null;
  if (!pane) {
    return { mode: 'skip', why: insideCmux(env)
      ? `runs in cmux tab ${surf} but that tab could not be verified; cmux hibernation not attempted, not killing`
      : `runs in cmux tab ${surf}, but agent-snooze is not running inside cmux (cmux only accepts commands from its own tabs); run agent-snooze from a cmux tab so cmux can hibernate it, not killing` };
  }
  const v = verifyPane(pane, { run, env, pid: session.pid });
  if (!v.ok) return { mode: 'skip', why: `cannot verify cmux tab (${v.why}); not killing` };
  return { mode: 'hibernate' };
}

/**
 * Snooze one evaluated candidate. Returns { ok, how, method, ms, freedMb } and logs every step.
 */
export function snooze(c, {
  procs, env = process.env, log, run = defaultRun, timeoutMs,
  // injectable for tests
  isAlive = alive, close = closeProcess, connector = connectorFor, sleep = sleepMs, now = Date.now,
  waitMs = SHELL_WAIT_MS, stableMs = TYPE_STABLE_MS, writeTty = writeToTty,
}) {
  const { session, adapter } = c;
  let { pane } = c;
  const tag = `${session.agent} pid ${session.pid} ${session.sessionId.slice(0, 8)}${pane ? ` [${pane.connector} ${pane.id}]` : ''}`;

  // Re-check right before acting.
  if (!isAlive(session.pid)) { log(`ABORT ${tag}: process already gone`); return { ok: false }; }
  const changed = adapter.recheck?.(session);
  if (changed) { log(`ABORT ${tag}: ${changed}`); return { ok: false }; }

  // 0.4.0: cmux tabs go to cmux's own Agent Hibernation when this cmux has it. cmux kills, shows its placeholder and
  // resumes on visit. A refusal is final: never fall back to killing.
  let plan;
  try { plan = cmuxPlan(session, pane, { run, env }); } catch (e) { plan = { mode: 'skip', why: `cmux check failed (${e.message}); not killing` }; }
  if (plan?.mode === 'skip') { log(`SKIP ${tag}: ${plan.why}`); return { ok: false, skipped: true, why: plan.why }; }
  if (plan?.mode === 'hibernate') return hibernateOne(c, pane, { env, log, run, isAlive, connector, sleep, now, tag });

  // HARD RULE (0.3.2): a connector that can prove which tab the session runs in (cmux) must prove it before we touch
  // that tab. On any doubt: nothing is done to the tab, the TTY message is used instead.
  const vconn = pane ? connector(pane) : null;
  if (vconn?.verify) {
    let v;
    try { v = vconn.verify(pane, { run, env, pid: session.pid }); } catch (e) { v = { ok: false, why: e.message }; }
    if (!v?.ok) {
      log(`ABORT-PARK: cannot verify cmux tab for ${tag} (${v?.why || 'unknown'}); nothing done to the tab, using the tty message`);
      pane = null;
    }
  }

  const method = parkMethod(session, pane, procs, env, connector);
  const resume = adapter.resumeCommand(session);
  const renameName = session.name || (session.agent === 'claude' && session.home
    ? claudeRenameName(findTranscript(session.home, session.sessionId)) : null);
  const { label, tabName } = pickLabel({
    // tab name only from the live-verified pane (never cmux's saved file by tty: stale after a cmux relaunch)
    tabName: pane?.connector === 'cmux' ? pane.tabName || null : null, renameName, fallback: pane?.label || session.sessionId.slice(0, 8),
  });
  // The cmux tab the session runs in (its own env), so a later plain `wake` can tell a reused tty apart.
  let surface = pane?.connector === 'cmux' ? pane.id : null;
  if (!surface) { try { surface = surfaceOfPid(session.pid, { run, env }); } catch { surface = null; } }
  let rec = {
    v: 2, agent: session.agent, sessionId: session.sessionId, cwd: resume.cwd, resume,
    label, tabName, surface: surface || null,
    idleDays: Math.round(c.idle ?? 0), pid: session.pid, tty: session.tty,
    pane: pane ? { connector: pane.connector, id: pane.id, label: pane.label ?? null, shellPid: pane.shellPid ?? null } : null,
    method, mark: null, parkedAt: new Date().toISOString(),
  };
  // Written before closing, so a hooked shell finds it on its very next prompt.
  rec = writeParked(rec, env);
  const hookMarker = method === 'hook' ? hookParkedFile(session.tty, env) : null;
  if (hookMarker) fs.writeFileSync(hookMarker, `${hookShellFor(session, procs, env)} ${recordKey(rec)}\n`);

  const ctx = { run, env };
  const conn = method !== 'hook' && method !== 'tty' ? connector(pane) : null;
  // Stop the terminal from restarting the agent once it exits (cmux: clear the tab's resume binding). Done for the
  // verified pane whatever the park method (0.4.0 fix: a hooked cmux shell used to keep its binding).
  const paneConn = pane ? connector(pane) : null;
  if (paneConn?.beforeClose) {
    try { const note = paneConn.beforeClose(pane, { ...ctx, pid: session.pid }); if (note) log(`${tag}: ${note}`); } catch (e) { log(`WARN ${tag}: ${e.message}`); }
  }

  const closed = close(session.pid, { timeoutMs });
  if (!closed.ok) {
    removeParked(rec, env);
    log(`FAIL ${tag}: still alive ${Math.round(closed.ms / 1000)}s after SIGTERM; left alone`);
    return { ok: false };
  }
  const slow = closed.ms > 5000 ? ` (slow exit ${Math.round(closed.ms / 1000)}s)` : '';

  let shown = method;
  if (conn) {
    // HARD RULE: type only into a plain shell that stayed plain for stableMs; never into an agent.
    const g = typeGate({ check: paneCheck(conn, pane, pane.tty || session.tty, ctx, { killedPid: session.pid, isAlive }), waitMs, stableMs, sleep, now });
    if (g.state === 'agent') {
      removeParked(rec, env);
      log(`ABORT-PARK ${tag}: terminal relaunched the agent (${g.why}); nothing typed, parked record removed`);
      return { ok: false, aborted: 'relaunched', why: g.why, hint: conn.relaunchHint || RELAUNCH_HINT };
    }
    if (g.state === 'ready') {
      const t = conn.typeLine(pane, wakeTypedLine(rec, shellKind(session, pane, procs)), ctx);
      if (!t.ok) { log(t.unverified ? `${t.error} for ${tag}; nothing typed, using tty message` : `WARN ${tag}: typing wake command failed (${t.error}); using tty message`); shown = 'tty'; }
    } else {
      log(`WARN ${tag}: tab not at a steady plain shell after ${Math.round((waitMs + stableMs) / 1000)}s (${g.why}); using tty message`);
      shown = 'tty';
    }
  }
  if (shown === 'tty' && !writeTty(session.tty, ttyMessage(rec))) log(`WARN ${tag}: could not write to ${session.tty}`);
  const mark = pane ? markPane(pane, rec, ctx, log) : null;
  if (shown !== method || mark) rec = writeParked({ ...rec, method: shown, mark }, env);

  log(`SNOOZED ${tag} via SIGTERM${slow}, parked=${shown}${mark ? ', tab marked 💤' : ''}, freed ~${c.memMb}MB, idle ${(c.idle ?? 0).toFixed(1)}d`);
  return { ok: true, method: shown, ms: closed.ms, freedMb: c.memMb };
}

/** cmux native hibernation of one verified tab. Records the session (method cmux-hibernate) only when cmux confirms. */
function hibernateOne(c, pane, { env, log, run, isAlive, connector, sleep, now, tag }) {
  const { session, adapter } = c;
  const conn = connector(pane);
  if (!conn?.hibernate) { log(`SKIP ${tag}: cmux connector cannot hibernate; not killing`); return { ok: false, skipped: true }; }
  const t0 = now();
  let r;
  try { r = conn.hibernate(pane, { run, env, pid: session.pid }); } catch (e) { r = { ok: false, reason: e.message }; }
  if (!r?.ok) {
    log(`SKIP: cmux refused hibernate: ${r?.reason || 'unknown'} [${tag}]`);
    return { ok: false, refused: true, code: r?.code || null, why: r?.reason || null };
  }
  // cmux waits for the agent's exit before answering; allow a short grace for the process table to catch up.
  for (let i = 0; i < 40 && isAlive(session.pid); i++) sleep(250);
  const gone = !isAlive(session.pid);
  const resume = adapter.resumeCommand(session);
  const renameName = session.name || (session.agent === 'claude' && session.home
    ? claudeRenameName(findTranscript(session.home, session.sessionId)) : null);
  const { label, tabName } = pickLabel({ tabName: pane.tabName || null, renameName, fallback: pane.label || session.sessionId.slice(0, 8) });
  writeParked({
    v: 2, agent: session.agent, sessionId: session.sessionId, cwd: resume.cwd, resume,
    label, tabName, surface: String(pane.id).toUpperCase(),
    idleDays: Math.round(c.idle ?? 0), pid: session.pid, tty: session.tty,
    pane: { connector: 'cmux', id: pane.id, label: pane.label ?? null, shellPid: pane.shellPid ?? null },
    method: HIBERNATE_METHOD, mark: null, parkedAt: new Date().toISOString(),
  }, env);
  const ms = now() - t0;
  log(`HIBERNATED (cmux native) ${tag}${gone ? '' : ` (WARN pid ${session.pid} still alive after cmux confirmed)`}, freed ~${c.memMb}MB, idle ${(c.idle ?? 0).toFixed(1)}d; open the tab in cmux to resume`);
  return { ok: true, method: HIBERNATE_METHOD, ms, freedMb: gone ? c.memMb : 0 };
}
