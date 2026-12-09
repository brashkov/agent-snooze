// `agent-snooze repark`: show the 💤 prompt again in tabs whose parked session lost it, typically after a
// reboot (the terminal app restored the tabs as plain shells). Dry run by default.
//
// Matching a record to a pane, first hit wins:
//   1. same connector + pane id, when the pane's cwd (if known) is the record's cwd
//      (cmux: surface ids can change after a restart, so when both sides have a tab name it must agree too)
//   2. cmux: same tab name (customTitle, 💤 ignored) + same cwd, when exactly one free tab fits
//   3. same cwd + same tab label (💤 prefixes ignored), when exactly one free pane fits
// The pane must sit at a plain shell (connector atShell). A pane that already shows this record's prompt
// (same boot, same pane, same shell pid) is left alone.
import fs from 'node:fs';
import { connectorFor } from './terminals/index.js';
import { wakeTypedLine, shellKind, markPane, typeGate, paneCheck, HIBERNATE_METHOD } from './park.js';
import { hibernateSupport } from './terminals/cmux.js';
import { writeParked, shownAtMs, bootTimeMs } from './state.js';
import { sleepMs } from './proc.js';

export const stripZz = (s) => String(s ?? '').replace(/💤\s*/gu, '').trim();
function real(p) { try { return fs.realpathSync(p); } catch { return p; } }
export const samePath = (a, b, rp = real) => !!a && !!b && (a === b || rp(a) === rp(b));

/** Pure: pick a pane for each record. Returns [{ rec, pane|null, how|reason }]. */
export function matchRecords(records, panes, { rp = real } = {}) {
  const used = new Set();
  const out = [];
  const key = (p) => `${p.connector}:${p.id}`;
  for (const rec of records) {
    const free = panes.filter((p) => !used.has(key(p)));
    let pane = null, how = null;
    const wantName = rec.pane?.connector === 'cmux' && rec.tabName ? stripZz(rec.tabName) : null;
    const nameOf = (p) => stripZz(p.tabName ?? p.label);
    if (rec.pane) {
      const byId = free.find((p) => p.connector === rec.pane.connector && p.id === rec.pane.id);
      if (byId && (!byId.cwd || samePath(byId.cwd, rec.cwd, rp)) && !(wantName && nameOf(byId) !== wantName)) { pane = byId; how = 'pane id'; }
    }
    if (!pane && wantName) {
      const fits = free.filter((p) => p.connector === 'cmux' && samePath(p.cwd, rec.cwd, rp) && nameOf(p) === wantName);
      if (fits.length === 1) { pane = fits[0]; how = 'tab name + cwd'; }
      else if (fits.length > 1) { out.push({ rec, pane: null, reason: `${fits.length} tabs named "${wantName}" in the same folder; not guessing` }); continue; }
    }
    if (!pane) {
      const want = stripZz(rec.pane?.label ?? rec.label);
      const fits = free.filter((p) => samePath(p.cwd, rec.cwd, rp) && (stripZz(p.label) === want || (wantName && p.connector === 'cmux' && nameOf(p) === wantName)));
      if (fits.length === 1) { pane = fits[0]; how = 'cwd + label'; }
      else if (fits.length > 1) { out.push({ rec, pane: null, reason: `${fits.length} tabs match cwd + label; not guessing` }); continue; }
    }
    if (!pane) { out.push({ rec, pane: null, reason: 'no matching tab' }); continue; }
    used.add(key(pane));
    out.push({ rec, pane, how });
  }
  return out;
}

/** Is the prompt for this record probably still on screen in this pane? */
export function alreadyShowing(rec, pane, boot) {
  if (shownAtMs(rec) < boot) return false; // parked before this boot: nothing survives a reboot
  if (!rec.pane || rec.pane.connector !== pane.connector || rec.pane.id !== pane.id) return false;
  if (rec.pane.shellPid && pane.shellPid) return rec.pane.shellPid === pane.shellPid;
  return true; // same boot, same pane, shell unknown (0.1 record): assume it is there
}

/**
 * @param records parked records (already pruned of running sessions)
 * @param panes   every pane from listAllPanes (cwd filled where known)
 */
export function repark({ records, panes, procs, env, run, log, apply = false, selfTty = null, boot = bootTimeMs(), force = false, gate = {} }) {
  const ctx = { run, env };
  // 0.4.0: cmux with native hibernation owns its tabs (placeholder + resume on visit): never type into cmux tabs then.
  // The cmux matching below only serves old cmux versions (the 0.3.x kill + wait-line fallback).
  const cmuxNative = panes.some((p) => p.connector === 'cmux') || records.some((r) => r.pane?.connector === 'cmux')
    ? !!hibernateSupport(ctx) : false;
  const typeable = panes.filter((p) => connectorFor(p)?.canType && !(selfTty && p.tty === selfTty) && !(cmuxNative && p.connector === 'cmux'));
  let done = 0, would = 0;
  const hib = records.filter((r) => r.method === HIBERNATE_METHOD);
  for (const rec of hib) log(`SKIP ${rec.agent} ${rec.sessionId.slice(0, 8)} "${rec.label}": hibernated by cmux; open its tab in cmux to resume`);
  for (const m of matchRecords(records.filter((r) => r.method !== HIBERNATE_METHOD), typeable)) {
    const { rec, pane } = m;
    const tag = `${rec.agent} ${rec.sessionId.slice(0, 8)} "${rec.label}"`;
    if (!pane) { log(`SKIP ${tag}: ${m.reason}`); continue; }
    const where = `${pane.connector} ${pane.id} "${pane.label}"`;
    if (!force && alreadyShowing(rec, pane, boot)) { log(`SKIP ${tag} [${where}]: prompt already showing`); continue; }
    const conn = connectorFor(pane);
    if (!conn.atShell(pane, ctx)) { log(`SKIP ${tag} [${where}]: tab is not at a plain shell${pane.current ? ` (${pane.current})` : ''}`); continue; }
    if (!apply) { would++; log(`WOULD-REPARK ${tag} [${where}] matched by ${m.how}`); continue; }
    // Same hard rule as snooze: a plain shell with no agent on the tty, steady for a moment, checked right before typing.
    const g = typeGate({ check: paneCheck(conn, pane, pane.tty, ctx), waitMs: 0, ...gate });
    if (g.state !== 'ready') { log(`SKIP ${tag} [${where}]: not typing (${g.why})`); continue; }
    const t = conn.typeLine(pane, wakeTypedLine(rec, shellKind(null, pane, procs)), ctx);
    if (!t.ok) { log(`FAIL ${tag} [${where}]: typing failed (${t.error})`); continue; }
    const next = {
      ...rec, tty: pane.tty || null, method: pane.connector, reparkedAt: new Date().toISOString(),
      pane: { connector: pane.connector, id: pane.id, label: pane.label ?? null, shellPid: pane.shellPid ?? null },
    };
    sleepMs(300);
    next.mark = markPane(pane, next, ctx, log) || null;
    writeParked(next, env);
    done++;
    log(`REPARKED ${tag} [${where}] matched by ${m.how}${next.mark ? ', tab marked 💤' : ''}`);
  }
  if (!apply) log(`dry run: ${would} of ${records.length} would be re-parked (add --apply)`);
  else log(`done: re-parked ${done} of ${records.length}`);
  return { done, would };
}
