// Parked-session records, one file per session: <state>/parked/<agent>-<sessionId>.json
//
// Keyed by session (not by tty) so the record survives a reboot, when every tty number changes.
// Records written by 0.1.x were keyed by tty (<state>/parked/ttys003.json); they are migrated on read.
//
// Record (v2):
//   { v: 2, agent, sessionId, cwd, label, resume: { argv, cwd }, idleDays, pid,
//     tty,                                   // the tty when parked (or re-parked); only valid this boot
//     pane: { connector, id, label, shellPid } | null,
//     method,                                // hook | <connector> | tty: how the 💤 prompt was shown
//     mark: {...} | null,                    // tab-title mark to undo on wake (connector-specific)
//     surface?,                              // cmux: CMUX_SURFACE_ID of the tab the session ran in (0.3.4)
//     parkedAt, reparkedAt? }                // ISO times
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parkedDir, hooksDir } from './config.js';
import { normTty, ttyKey } from './tty.js';

export const recordKey = (rec) => `${rec.agent}-${rec.sessionId}`;
export const parkedFile = (key, env) => path.join(parkedDir(env), `${key}.json`);
/** Marker a v2 hooked shell tests with builtins only: "<shell pid> <record key>". */
export const hookParkedFile = (tty, env) => { const k = ttyKey(tty); return k ? path.join(hooksDir(env), `${k}.parked`) : null; };

/** `sysctl kern.boottime` output -> ms, or null. "{ sec = 1765263000, usec = 123456 } Tue Dec  9 ..." */
export function parseBoottime(text) {
  const m = /sec\s*=\s*(\d+)\s*,\s*usec\s*=\s*(\d+)/.exec(String(text || ''));
  return m ? Number(m[1]) * 1000 + Math.floor(Number(m[2]) / 1000) : null;
}
let bootCache = null;
/** When this machine booted (ms): macOS `sysctl kern.boottime`, else now - os.uptime(). A tty in a record parked before this is stale. */
export function bootTimeMs() {
  if (bootCache != null) return bootCache;
  if (process.platform === 'darwin') {
    try { bootCache = parseBoottime(execFileSync('/usr/sbin/sysctl', ['-n', 'kern.boottime'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 })); } catch { /* fall back */ }
  }
  if (bootCache == null) bootCache = Date.now() - os.uptime() * 1000;
  return bootCache;
}

/** The cmux tab a record was parked in, or null (not cmux / unknown). */
export const recordSurface = (rec) => (rec?.surface || (rec?.pane?.connector === 'cmux' ? rec.pane.id : null) || null)?.toUpperCase?.() ?? null;

/**
 * May a plain `wake` (no --session) trust this record's tty for the current terminal?
 * Only when the tty was written after the last boot AND the record was parked in this same terminal:
 * inside cmux (CMUX_SURFACE_ID set) or for a record parked in cmux, the surface ids must be equal (cmux reuses ttys
 * and gives tabs new ids after it restarts); for tmux records, TMUX_PANE must equal the parked pane.
 * Returns { ok, why }.
 */
export function ttyTrusted(rec, { tty, env = process.env, boot = bootTimeMs() } = {}) {
  const dev = normTty(tty);
  if (!rec || !dev || rec.tty !== dev) return { ok: false, why: 'different terminal (tty)' };
  if (shownAtMs(rec) < boot) return { ok: false, why: 'parked before the last restart' };
  const cur = env.CMUX_SURFACE_ID ? String(env.CMUX_SURFACE_ID).toUpperCase() : null;
  const was = recordSurface(rec);
  if (cur || was) {
    if (!cur || !was) return { ok: false, why: cur ? 'parked outside this cmux tab' : 'parked in a cmux tab' };
    if (cur !== was) return { ok: false, why: 'parked in another cmux tab (or before cmux restarted)' };
  }
  if (rec.pane?.connector === 'tmux' && env.TMUX_PANE && env.TMUX_PANE !== rec.pane.id) return { ok: false, why: 'parked in another tmux pane' };
  return { ok: true, why: 'same terminal since the last boot' };
}
/** Last time the record's tty/pane was (re)written. */
export const shownAtMs = (rec) => Math.max(Date.parse(rec.parkedAt || 0) || 0, Date.parse(rec.reparkedAt || 0) || 0);

/** v1 (tty-keyed) -> v2. Pure. */
export function upgradeRecord(rec) {
  if (!rec || typeof rec !== 'object' || !rec.agent || !rec.sessionId) return null;
  const { ttyKey: _drop, v: _v, ...rest } = rec;
  const pane = rec.pane ? { connector: rec.pane.connector, id: rec.pane.id, label: rec.pane.label ?? null, shellPid: rec.pane.shellPid ?? null } : null;
  return {
    v: 2, ...rest,
    cwd: rec.cwd ?? rec.resume?.cwd ?? null,
    label: rec.label ?? rec.sessionId.slice(0, 8),
    tty: normTty(rec.tty),
    pane,
    mark: rec.mark ?? null,
  };
}

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }

export function writeParked(rec, env) {
  const r = upgradeRecord(rec);
  const f = parkedFile(recordKey(r), env);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f + '.tmp', JSON.stringify(r, null, 1));
  fs.renameSync(f + '.tmp', f);
  return r;
}

/** Remove a record and, if it points at it, the hooked shell's marker. */
export function removeParked(rec, env) {
  if (!rec) return;
  try { fs.unlinkSync(parkedFile(recordKey(rec), env)); } catch { /* already gone */ }
  const m = hookParkedFile(rec.tty, env);
  if (m) {
    try {
      const [, key] = fs.readFileSync(m, 'utf8').trim().split(/\s+/);
      if (key === recordKey(rec)) fs.unlinkSync(m);
    } catch { /* none */ }
  }
}

/**
 * Every parked record, oldest first. Legacy tty-keyed files are migrated in place
 * (rewritten under the session key, old file removed). Two records for one session: the newer wins.
 */
export function listParked(env) {
  const dir = parkedDir(env);
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return []; }
  const byKey = new Map();
  for (const f of files) {
    const raw = readJson(path.join(dir, f));
    const rec = upgradeRecord(raw);
    if (!rec) continue;
    const key = recordKey(rec);
    if (f !== `${key}.json`) {
      // migrate: keep whichever is newer
      const cur = byKey.get(key) || upgradeRecord(readJson(parkedFile(key, env)));
      try {
        if (!cur || shownAtMs(rec) > shownAtMs(cur)) writeParked(rec, env);
        fs.unlinkSync(path.join(dir, f));
      } catch { /* read-only state dir: still list it */ }
      if (cur && shownAtMs(cur) >= shownAtMs(rec)) continue;
    }
    byKey.set(key, rec);
  }
  return [...byKey.values()].sort((a, b) => shownAtMs(a) - shownAtMs(b));
}

/** By record key (claude-<uuid>), exact session id, or a session id prefix of 8+ characters. */
export function findParked(id, env) {
  if (!id) return null;
  const s = String(id);
  const all = listParked(env);
  return all.find((r) => recordKey(r) === s || r.sessionId === s)
    || (s.length >= 8 ? all.filter((r) => r.sessionId.startsWith(s)).pop() : null)
    || null;
}

/**
 * The record shown on this tty during this boot (newest) and parked in this same terminal (see ttyTrusted), or null.
 * Ttys from before a reboot or a cmux restart never match.
 */
export function findByTty(tty, env, boot = bootTimeMs()) {
  const dev = normTty(tty);
  if (!dev) return null;
  return listParked(env).filter((r) => ttyTrusted(r, { tty: dev, env: env || process.env, boot }).ok).pop() || null;
}

/** Drop records whose session runs again (resumed by hand, in another tab, ...). Returns the removed ones. */
export function pruneRunning(sessions, env, log) {
  const live = new Set(sessions.map((s) => `${s.agent}-${s.sessionId}`));
  const gone = [];
  for (const rec of listParked(env)) {
    if (!live.has(recordKey(rec))) continue;
    removeParked(rec, env);
    gone.push(rec);
    log?.(`UNPARK ${rec.agent} ${rec.sessionId}: running again`);
  }
  return gone;
}

/** The stable shape printed by `agent-snooze parked --json`. */
export function publicRecord(rec) {
  return {
    agent: rec.agent,
    sessionId: rec.sessionId,
    cwd: rec.cwd,
    label: rec.label,
    connector: rec.pane?.connector ?? null,
    paneId: rec.pane?.id ?? null,
    paneLabel: rec.pane?.label ?? null,
    tty: rec.tty ?? null,
    parkedAt: rec.parkedAt ?? null,
    reparkedAt: rec.reparkedAt ?? null,
    idleDays: rec.idleDays ?? null,
    method: rec.method ?? null,
    resume: rec.resume,
  };
}
