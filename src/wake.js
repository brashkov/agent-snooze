// `agent-snooze wake`: find this terminal's parked session and resume it.
import fs from 'node:fs';
import os from 'node:os';
import readline from 'node:readline';
import { spawnSync, execFileSync } from 'node:child_process';
import { readProcs } from './proc.js';
import { normTty } from './tty.js';
import { q, fishQ, wakeTypedLine, unmarkPane, HIBERNATE_METHOD } from './park.js';
import { removeParked, findParked, findByTty, listParked } from './state.js';
import { run, sleepMs } from './proc.js';
import { AGENTS } from './agents/index.js';
import cmux, { insideCmux } from './terminals/cmux.js';

export { HIBERNATE_METHOD };
/** Is this record's session running again (any tab)? */
export function sessionRunning(rec, { env = process.env } = {}) {
  const procs = readProcs();
  return AGENTS.some((a) => { try { return a.listSessions({ run, env, procs }).some((s) => s.agent === rec.agent && s.sessionId === rec.sessionId); } catch { return false; } });
}

/**
 * Wake a record cmux hibernated (0.4.0): cmux owns it. Ask cmux to wake that tab in place; never start the agent here
 * (cmux would resume it too on the next tab visit: two copies of one conversation).
 * Clears the record once the session runs again.
 */
export function wakeHibernated(rec, { env = process.env, say, log, conn = cmux, isRunning = sessionRunning, sleep = sleepMs, waitMs = 30_000, stepMs = 1000 } = {}) {
  const tag = `${rec.agent} ${rec.sessionId}`;
  const visit = `Open its tab in cmux ("${rec.tabName || rec.label}"); cmux resumes it on visit (or press Resume on the placeholder).`;
  if (isRunning(rec, { env })) { removeParked(rec, env); log(`WAKE ${tag}: already running again`); say(`${rec.label} is already running again.`); return 0; }
  if (!insideCmux(env)) { say(`${rec.label} was hibernated by cmux. ${visit}\n(agent-snooze can ask cmux to wake it only from a cmux tab.)`); return 1; }
  const r = conn.wake(rec.surface || rec.pane?.id, { run, env });
  if (!r.ok) {
    if (r.code === 'not_hibernated' && isRunning(rec, { env })) { removeParked(rec, env); say(`${rec.label} is already running again.`); return 0; }
    log(`WAKE-REFUSED ${tag}: ${r.reason}`);
    const gone = r.code === 'surface_not_found';
    say(`cmux did not wake ${rec.label}: ${r.reason}.\n${gone ? 'That tab id is not in this cmux session (cmux may have restarted). ' : ''}${visit}`
      + `\nAfter it runs, the record clears by itself. Or resume by hand in any tab: ${resumeLine(rec)}`);
    return 1;
  }
  for (let t = 0; t <= waitMs; t += stepMs) {
    if (isRunning(rec, { env })) { removeParked(rec, env); log(`WAKE ${tag} (cmux native, tab ${rec.surface})`); say(`Woke ${rec.label} in its cmux tab (same session).`); return 0; }
    sleep(stepMs);
  }
  log(`WAKE ${tag}: cmux accepted the wake, session not seen running yet`);
  say(`cmux is resuming ${rec.label} in its tab; the record clears once it runs (agent-snooze parked).`);
  return 0;
}

/** This process's controlling terminal. */
export function currentTty(procs = readProcs()) {
  const own = procs.get(process.pid)?.tty;
  if (own) return own;
  try { return normTty(execFileSync('tty', { stdio: ['inherit', 'pipe', 'ignore'], encoding: 'utf8' }).trim()); } catch { return null; }
}

function ask(prompt, output) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) return resolve(true);
    const rl = readline.createInterface({ input: process.stdin, output });
    let done = false;
    const finish = (v) => { if (!done) { done = true; rl.close(); resolve(v); } };
    rl.on('SIGINT', () => finish(false));
    rl.on('close', () => finish(false));
    rl.question(prompt, () => finish(true));
  });
}

const DAY = 86_400_000;
const clean = (v) => String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim();
/** Idle days now: idle when parked + days asleep since. */
export const idleNow = (rec, now = Date.now()) => Math.round((rec.idleDays || 0) + Math.max(0, now - (Date.parse(rec.parkedAt || 0) || now)) / DAY);
const tildify = (p, home = os.homedir()) => (p && home && (p === home || p.startsWith(home + '/')) ? '~' + p.slice(home.length) : p);

/** The numbered pick-list text (one line per record). */
export function pickList(records, { now = Date.now(), home = os.homedir() } = {}) {
  return records.map((r, i) => `  ${i + 1}) ${clean(r.agent)}  "${clean(r.label)}"  ${clean(tildify(r.cwd, home))}  idle ${idleNow(r, now)}d  (${r.sessionId.slice(0, 8)})${r.method === HIBERNATE_METHOD ? '  [cmux hibernated]' : ''}`).join('\n');
}

/**
 * No trusted record for this terminal: show every parked session and let the person choose.
 * Not interactive (no tty on stdin): print the list, return null (the caller exits non-zero).
 * Returns the chosen record or null (q, empty, Ctrl-C, bad input).
 */
export async function pickRecord(records, { input = process.stdin, output = process.stdout, interactive = !!input.isTTY, why = null, now } = {}) {
  const w = (m) => output.write(m + '\n');
  w(`${why ? `${why}. ` : ''}Sleeping sessions:`);
  w(pickList(records, { now }));
  if (!interactive) { w('Not interactive: resume one with  agent-snooze wake --session <id>'); return null; }
  const answer = await new Promise((resolve) => {
    const rl = readline.createInterface({ input, output });
    let done = false;
    const finish = (v) => { if (!done) { done = true; rl.close(); resolve(v); } };
    rl.on('SIGINT', () => finish(null));
    rl.on('close', () => finish(null));
    rl.question(`Pick a number to resume (q to quit): `, (a) => finish(a));
  });
  const n = Number(String(answer ?? '').trim());
  return Number.isInteger(n) && n >= 1 && n <= records.length ? records[n - 1] : null;
}

/** Shell line that resumes a parked record (cwd + argv, single-quoted). */
export const resumeLine = (rec, shell = 'posix') => {
  const qq = shell === 'fish' ? fishQ : q;
  return `cd ${qq(rec.resume.cwd)} && ${rec.resume.argv.map(qq).join(' ')}`;
};

/**
 * emit=true: talk to the user on stderr and print only the resume line on stdout, for `eval "$(... wake --emit)"`.
 * The agent then runs as the shell's own child, with no Node process left in between.
 */
export async function wake({ tty = null, session = null, dismiss = false, now = false, emit = false, lazy = false, shell = 'posix', env = process.env, log, pick = pickRecord, boot, hib = null }) {
  const say = (m) => (emit ? process.stderr : process.stdout).write(m + '\n');
  // --session (typed by 0.2+ and by repark) names the record. Without it, this terminal's tty counts only when the
  // record was parked after the last boot in this same terminal (cmux reuses ttys and renumbers tabs on restart).
  // Otherwise: a numbered pick-list.
  const dev = session ? null : normTty(tty) || currentTty();
  let rec = session ? findParked(session, env) : findByTty(dev, env, boot);
  if (!rec && session) { say(`Session ${session} is not snoozed (already resumed?).`); return 1; }
  if (!rec) {
    const all = listParked(env);
    if (!all.length) { say('Nothing is snoozed.'); return 1; }
    rec = await pick(all, { output: emit ? process.stderr : process.stdout, why: `Nothing snoozed in this terminal${dev ? ` (${dev})` : ''} that it can prove` });
    if (!rec) return 1;
    now = true; // the person just chose it
  }
  // cmux owns hibernated tabs: wake them through cmux, never by starting the agent here.
  if (rec.method === HIBERNATE_METHOD) {
    if (lazy) return 1;
    if (dismiss) { removeParked(rec, env); log(`DISMISS ${rec.agent} ${rec.sessionId} (cmux hibernated)`); say(`Forgot it here. cmux still holds it hibernated: open its tab in cmux to resume.`); return 0; }
    return (hib || wakeHibernated)(rec, { env, say, log });
  }
  const where = dev || rec.tty || 'its tab';
  const done = () => { removeParked(rec, env); unmarkPane(rec, { run, env }); };
  // --dismiss: forget it (the hook's Ctrl-C path). The session can still be resumed by hand.
  if (dismiss) { done(); log(`DISMISS ${rec.agent} ${rec.sessionId} on ${where}`); say(`Dismissed. Resume later with:\n  ${resumeLine(rec, shell)}`); return 0; }
  const line = resumeLine(rec, shell);

  // --lazy: print the shell-only waiting line (printf + read, then wake --now) without touching the record.
  // Used by the shell hook, so even there Node exits at once and the shell waits.
  if (lazy) { process.stdout.write(wakeTypedLine(rec, shell === 'fish' ? 'fish' : 'posix') + '\n'); return 0; }

  if (!now) {
    const out = emit ? process.stderr : process.stdout;
    if (out.isTTY) out.write('\x1b[H\x1b[2J\x1b[3J');
    const yes = await ask(`💤 ${rec.label} is asleep (idle ${rec.idleDays}d). Press Enter to resume, Ctrl-C to dismiss. `, out);
    if (!yes) {
      done();
      log(`DISMISS ${rec.agent} ${rec.sessionId} on ${where}`);
      say(`\nDismissed. Resume later with:\n  ${line}`);
      return 130;
    }
  }
  if (!fs.existsSync(rec.resume.cwd)) {
    say(`The session's folder is gone: ${rec.resume.cwd}\nResume by hand with: ${line}`);
    return 1;
  }
  done();
  log(`WAKE ${rec.agent} ${rec.sessionId} on ${where}${emit ? ' (shell eval)' : ''}`);
  if (emit) { process.stdout.write(line + '\n'); return 0; }
  process.on('SIGINT', () => {}); // Ctrl-C belongs to the agent now
  const r = spawnSync(rec.resume.argv[0], rec.resume.argv.slice(1), { cwd: rec.resume.cwd, stdio: 'inherit', env });
  if (r.error) { say(`Could not start ${rec.resume.argv[0]}: ${r.error.message}\nResume by hand with: ${line}`); return 1; }
  return r.status ?? 0;
}
