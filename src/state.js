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
//     parkedAt, reparkedAt? }                // ISO times
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parkedDir, hooksDir } from './config.js';
import { normTty, ttyKey } from './tty.js';

export const recordKey = (rec) => `${rec.agent}-${rec.sessionId}`;
export const parkedFile = (key, env) => path.join(parkedDir(env), `${key}.json`);
/** Marker a v2 hooked shell tests with builtins only: "<shell pid> <record key>". */
export const hookParkedFile = (tty, env) => { const k = ttyKey(tty); return k ? path.join(hooksDir(env), `${k}.parked`) : null; };

/** When this machine booted (ms). A tty in a record parked before this is stale. */
export function bootTimeMs() { return Date.now() - os.uptime() * 1000; }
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

/** The record shown on this tty during this boot (newest), or null. Ttys from before a reboot never match. */
export function findByTty(tty, env, boot = bootTimeMs()) {
  const dev = normTty(tty);
  if (!dev) return null;
  return listParked(env).filter((r) => r.tty === dev && shownAtMs(r) >= boot).pop() || null;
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
