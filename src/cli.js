import { readProcs, run, sampleCpu, cwdOf } from './proc.js';
import { makeLogger } from './log.js';
import { AGENTS } from './agents/index.js';
import { listAllPanes } from './terminals/index.js';
import { evaluate, protectedPids } from './discover.js';
import { snooze, parkMethod, cmuxPlan, HIBERNATE_METHOD } from './park.js';
import { listParked, findParked, pruneRunning, publicRecord } from './state.js';
import { repark } from './repark.js';
import { schedule } from './schedule.js';
import { wake, currentTty, resumeLine } from './wake.js';
import { initSnippet } from './hook.js';
import { DEFAULT_DAYS, CPU_SAMPLES, CPU_SAMPLE_MS } from './config.js';
import { selfCommandInfo } from './invoke.js';

const HELP = `agent-snooze: close idle AI coding-agent sessions and park the tab on a resume prompt

Usage:
  agent-snooze [--days N] [--only <pid|pane|session>]   dry run: show what would be snoozed
  agent-snooze --apply [--days N] [--only ...]           snooze idle sessions
  agent-snooze wake [--now] [--emit]                     resume the session parked on this terminal
                                                         (cmux-hibernated: asks cmux to wake its tab)
                                                         (unproven terminal, e.g. after a cmux restart: pick-list)
                                                         (--emit: print the resume command for eval;
                                                         --shell fish: quote for fish; --lazy: print the shell-only wait line)
                                                         (--session ID: that parked session, not this tty)
  agent-snooze parked [--json]                           show parked sessions (alias: list)
  agent-snooze is-parked <sessionId>                     exit 0 if that session is parked, else 1
  agent-snooze repark [--apply] [--force] [--session ID] after a reboot: show the 💤 prompt again in
                                                         matching tabs that sit at a plain shell
  agent-snooze schedule on|off|status [--days N]         daily --apply run at 10:00 (macOS LaunchAgent;
                                                         Linux: prints a cron line)
  agent-snooze init zsh|bash|fish                        print the shell hook (add to your rc file)

Options:
  --days N     idle threshold in days (default ${DEFAULT_DAYS}); idle = newest message in the transcript
  --only X     limit to one pid, pane id (tmux %3, herdr t5) or session id prefix
  --apply      actually close and park (default is a dry run)

cmux with \`agent hibernate\`: agent-snooze hands idle cmux tabs to cmux's own Agent Hibernation
(WOULD-HIBERNATE / HIBERNATED); if cmux refuses (tab on screen, busy, unsent input...) the agent is left running.
`;

export function parseArgs(argv) {
  const o = {
    cmd: 'snooze', apply: false, days: DEFAULT_DAYS, only: null, tty: null, now: false, emit: false, lazy: false,
    wakeShell: 'posix', shell: null, session: null, dismiss: false, json: false, force: false, arg: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === '--apply') o.apply = true;
    else if (a === '--dry-run') o.apply = false;
    else if (a === '--days') { o.days = Number(val()); if (!Number.isFinite(o.days) || o.days < 0) throw new Error('--days must be a number >= 0'); }
    else if (a === '--only') o.only = val();
    else if (a === '--tty') o.tty = val();
    else if (a === '--now') o.now = true;
    else if (a === '--emit') o.emit = true;
    else if (a === '--lazy') o.lazy = true;
    else if (a === '--session') o.session = val();
    else if (a === '--json') o.json = true;
    else if (a === '--force') o.force = true;
    else if (a === '--dismiss') o.dismiss = true;
    else if (a === '--shell') { o.wakeShell = val() === 'fish' ? 'fish' : 'posix'; }
    else if (a === '-h' || a === '--help' || a === 'help') o.cmd = 'help';
    else if (['wake', 'list', 'parked', 'is-parked', 'repark', 'schedule', 'init'].includes(a) && o.cmd === 'snooze') o.cmd = a === 'list' ? 'parked' : a;
    else if (o.cmd === 'init' && !o.shell) o.shell = a;
    else if ((o.cmd === 'is-parked' || o.cmd === 'schedule') && !o.arg) o.arg = a;
    else throw new Error(`unknown argument: ${a}`);
  }
  return o;
}

function snoozeCmd(o) {
  const mode = o.apply ? 'APPLY' : 'DRY';
  const log = makeLogger({ mode });
  const env = process.env;
  const self = selfCommandInfo(); // warns on stderr when run from an npx cache
  if (o.apply && self.warning) log(`WARN running from a temporary npx cache; install with: npm i -g agent-snooze`);
  const procs = readProcs();
  const ctx = { run, env, procs };
  const sessions = liveSessions(ctx);
  pruneRunning(sessions, env, log);
  const panes = listAllPanes(ctx);
  const adapters = Object.fromEntries(AGENTS.map((a) => [a.name, a]));
  const results = evaluate({
    sessions, panes, procs, adapters,
    protect: protectedPids(procs), selfTty: currentTty(procs), days: o.days, only: o.only,
    sampleCpu: (pids) => sampleCpu(pids, { samples: CPU_SAMPLES, intervalMs: CPU_SAMPLE_MS }),
  });
  if (o.only && !results.length) { log(`nothing matches --only ${o.only}`); return 1; }

  for (const r of results) {
    const s = r.session;
    const where = r.pane ? `${r.pane.connector} ${r.pane.id} "${r.pane.label}"` : (s.tty || 'no tty');
    const idle = r.idle == null ? '' : ` idle ${r.idle.toFixed(1)}d`;
    let plan = null;
    if (r.ok) { try { plan = cmuxPlan(s, r.pane, { run, env }); } catch (e) { plan = { mode: 'skip', why: `cmux check failed (${e.message}); not killing` }; } }
    if (plan?.mode === 'skip') { r.ok = false; r.reason = plan.why; }
    if (r.ok && plan?.mode === 'hibernate') {
      r.method = HIBERNATE_METHOD;
      log(`${o.apply ? 'HIBERNATING' : 'WOULD-HIBERNATE'} (cmux native) ${s.agent} pid ${s.pid} ${s.sessionId.slice(0, 8)} [${where}]${idle} mem ${r.memMb}MB`);
    } else if (r.ok) {
      r.method = parkMethod(s, r.pane, procs, env);
      log(`${o.apply ? 'SNOOZING' : 'WOULD-SNOOZE'} ${s.agent} pid ${s.pid} ${s.sessionId.slice(0, 8)} [${where}]${idle} mem ${r.memMb}MB park=${r.method}`);
    } else {
      log(`SKIP ${s.agent} pid ${s.pid} ${s.sessionId.slice(0, 8)} [${where}]${idle}: ${r.reason}`);
    }
  }
  const cands = results.filter((r) => r.ok);
  if (!o.apply) { log(`dry run: ${cands.length} of ${results.length} would be snoozed (add --apply)`); return 0; }

  let done = 0, freed = 0, skipped = 0;
  const aborted = [];
  for (const c of cands) {
    const res = snooze(c, { procs, env, log, run });
    if (res.ok) { done++; freed += res.freedMb || 0; }
    else if (res.aborted) aborted.push({ c, res });
    else if (res.refused || res.skipped) skipped++;
  }
  log(`done: snoozed ${done} of ${cands.length}${skipped ? ` (${skipped} skipped: cmux refused or could not verify; nothing killed)` : ''}, freed ~${freed}MB`);
  for (const { c, res } of aborted) {
    log(`ABORT-PARK ${c.session.agent} ${c.session.sessionId.slice(0, 8)}: ${res.why}. ${res.hint}`);
  }
  return done === cands.length ? 0 : 1;
}

function liveSessions(ctx) {
  return AGENTS.flatMap((a) => { try { return a.listSessions(ctx); } catch { return []; } });
}

/** Parked records, minus sessions that are running again (those records are removed). */
function currentParked(log) {
  const procs = readProcs();
  pruneRunning(liveSessions({ run, env: process.env, procs }), process.env, log);
  return { procs, records: listParked() };
}

function parkedCmd(o) {
  const { records } = currentParked(makeLogger({ mode: 'LIST', quiet: true }));
  if (o.json) { process.stdout.write(JSON.stringify(records.map(publicRecord), null, 2) + '\n'); return 0; }
  if (!records.length) { console.log('No snoozed sessions.'); return 0; }
  for (const p of records) {
    const where = p.pane ? `${p.pane.connector} ${p.pane.id}` : (p.tty || 'no tab');
    const how = p.method === HIBERNATE_METHOD
      ? `open the tab in cmux (it resumes on visit), or: agent-snooze wake --session ${p.sessionId}`
      : resumeLine(p);
    console.log(`${p.agent} ${p.sessionId}  "${p.label}"  [${where}]  parked ${p.parkedAt}${p.reparkedAt ? `, re-parked ${p.reparkedAt}` : ''} via ${p.method}\n    resume: ${how}`);
  }
  return 0;
}

function isParkedCmd(o) {
  if (!o.arg) { console.error('usage: agent-snooze is-parked <sessionId>'); return 2; }
  currentParked(makeLogger({ mode: 'LIST', quiet: true }));
  return findParked(o.arg) ? 0 : 1;
}

function reparkCmd(o) {
  const log = makeLogger({ mode: o.apply ? 'REPARK' : 'REPARK-DRY' });
  const parked = currentParked(log);
  const { procs } = parked;
  const records = o.session ? parked.records.filter((r) => r.sessionId.startsWith(o.session) || `${r.agent}-${r.sessionId}`.startsWith(o.session)) : parked.records;
  if (!records.length) { log(o.session ? `nothing parked matches --session ${o.session}` : 'nothing is parked'); return 0; }
  const ctx = { run, env: process.env, procs };
  const panes = listAllPanes(ctx);
  const need = panes.filter((p) => !p.cwd && p.shellPid).map((p) => p.shellPid);
  const cwds = cwdOf(need);
  for (const p of panes) if (!p.cwd && cwds.has(p.shellPid)) p.cwd = cwds.get(p.shellPid);
  repark({ records, panes, procs, env: process.env, run, log, apply: o.apply, force: o.force, selfTty: currentTty(procs) });
  return 0;
}

export async function main(argv) {
  let o;
  try { o = parseArgs(argv); } catch (e) { console.error(`agent-snooze: ${e.message}\n\n${HELP}`); return 2; }
  switch (o.cmd) {
    case 'help': console.log(HELP); return 0;
    case 'parked': return parkedCmd(o);
    case 'is-parked': return isParkedCmd(o);
    case 'repark': return reparkCmd(o);
    case 'schedule': {
      if (!['on', 'off', 'status'].includes(o.arg)) { console.error('usage: agent-snooze schedule on|off|status [--days N]'); return 2; }
      return schedule(o.arg, { days: o.days });
    }
    case 'wake': return wake({ tty: o.tty, session: o.session, dismiss: o.dismiss, now: o.now, emit: o.emit, lazy: o.lazy, shell: o.wakeShell, log: makeLogger({ mode: 'WAKE', quiet: true }) });
    case 'init': {
      const s = initSnippet(o.shell);
      if (!s) { console.error('usage: agent-snooze init zsh|bash|fish'); return 2; }
      process.stdout.write(s);
      return 0;
    }
    default: return snoozeCmd(o);
  }
}
