// Process table helpers. All parsing is pure so it can be unit tested with fixtures.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { normTty } from './tty.js';

export function run(cmd, args, { timeout = 15_000, env = process.env } = {}) {
  try {
    const stdout = execFileSync(cmd, args, {
      encoding: 'utf8', timeout, env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024,
    });
    return { ok: true, stdout, stderr: '' };
  } catch (e) {
    return { ok: false, stdout: e.stdout?.toString() ?? '', stderr: e.stderr?.toString() || String(e.message) };
  }
}

const PS_RE = /^\s*(\d+)\s+(\d+)\s+([\d.,]+)\s+(\d+)\s+(\S+)\s+(.*)$/;

/** Parse `ps -axo pid=,ppid=,pcpu=,rss=,tty=,comm=` into Map<pid, row>. */
export function parsePs(stdout) {
  const rows = new Map();
  for (const line of stdout.split('\n')) {
    const m = PS_RE.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    rows.set(pid, {
      pid,
      ppid: Number(m[2]),
      cpu: Number(m[3].replace(',', '.')),
      rssKb: Number(m[4]),
      tty: normTty(m[5]),
      comm: m[6].trim(),
      name: path.basename(m[6].trim()).replace(/^-/, ''),
    });
  }
  return rows;
}

export function readProcs(runFn = run) {
  const r = runFn('ps', ['-axo', 'pid=,ppid=,pcpu=,rss=,tty=,comm=']);
  return parsePs(r.stdout || '');
}

/** pid itself plus every parent up to init. */
export function ancestors(procs, pid) {
  const out = new Set();
  let p = pid;
  while (p > 1 && !out.has(p)) {
    out.add(p);
    const row = procs.get(p);
    if (!row) break;
    p = row.ppid;
  }
  return out;
}

export function descendants(procs, pid) {
  const kids = new Map();
  for (const row of procs.values()) {
    if (!kids.has(row.ppid)) kids.set(row.ppid, []);
    kids.get(row.ppid).push(row.pid);
  }
  const out = new Set();
  const stack = [...(kids.get(pid) || [])];
  while (stack.length) {
    const c = stack.pop();
    if (out.has(c)) continue;
    out.add(c);
    stack.push(...(kids.get(c) || []));
  }
  return out;
}

export function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

export function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function waitFor(fn, timeoutMs, stepMs = 500) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fn()) return true;
    sleepMs(stepMs);
  }
  return fn();
}

/** ps TIME ("[dd-][hh:]mm:ss[.cc]") -> seconds, or null. */
export function parseCpuTime(s) {
  const m = /^\s*(?:(\d+)-)?([\d:.,]+)\s*$/.exec(String(s ?? ''));
  if (!m) return null;
  const parts = m[2].replace(',', '.').split(':').map(Number);
  if (!parts.length || parts.some((n) => !Number.isFinite(n))) return null;
  let sec = 0;
  for (const n of parts) sec = sec * 60 + n;
  return sec + (m[1] ? Number(m[1]) * 86400 : 0);
}

/** Parse `ps -o pid=,time= -p ...` into Map<pid, cpu seconds>. */
export function parsePsTimes(stdout) {
  const out = new Map();
  for (const line of String(stdout).split('\n')) {
    const m = /^\s*(\d+)\s+(\S+)\s*$/.exec(line);
    const t = m && parseCpuTime(m[2]);
    if (t != null) out.set(Number(m[1]), t);
  }
  return out;
}

/** Total CPU seconds used so far, per pid. Linux: /proc (tick resolution); elsewhere ps (centiseconds on macOS). */
export function cpuSeconds(pids, { runFn = run, procfs = fs.existsSync('/proc/self/stat') } = {}) {
  if (!pids.length) return new Map();
  if (procfs) {
    const out = new Map();
    for (const pid of pids) {
      try {
        const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const f = st.slice(st.lastIndexOf(')') + 2).split(' '); // fields after "(comm)", starting at field 3
        out.set(pid, (Number(f[11]) + Number(f[12])) / 100); // utime + stime, USER_HZ is 100 on Linux
      } catch { /* gone */ }
    }
    return out;
  }
  const r = runFn('ps', ['-o', 'pid=,time=', '-p', pids.join(',')]);
  return parsePsTimes(r.stdout || '');
}

/**
 * CPU % of a set of pids, measured fresh: `samples` readings, each over `intervalMs`.
 * Unlike ps %cpu (a decaying average), each number is what they really used in that interval.
 */
export function sampleCpu(pids, { samples = 3, intervalMs = 1000, read = cpuSeconds, sleep = sleepMs, clock = Date.now } = {}) {
  const out = [];
  let prev = read(pids), t0 = clock();
  for (let i = 0; i < samples; i++) {
    sleep(intervalMs);
    const cur = read(pids), t1 = clock();
    let used = 0;
    for (const [pid, sec] of cur) if (prev.has(pid)) used += Math.max(0, sec - prev.get(pid));
    out.push(Math.round((used / Math.max(1e-3, (t1 - t0) / 1000)) * 1000) / 10);
    prev = cur; t0 = t1;
  }
  return out;
}

/** Parse `lsof -a -d cwd -F pn` into Map<pid, cwd>. */
export function parseLsofCwd(stdout) {
  const out = new Map();
  let pid = null;
  for (const line of String(stdout).split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n') && pid && !out.has(pid)) out.set(pid, line.slice(1));
  }
  return out;
}

/** Working directory per pid (one lsof call; /proc on Linux). */
export function cwdOf(pids, { runFn = run, procfs = fs.existsSync('/proc/self/cwd') } = {}) {
  if (!pids.length) return new Map();
  if (procfs) {
    const out = new Map();
    for (const pid of pids) { try { out.set(pid, fs.readlinkSync(`/proc/${pid}/cwd`)); } catch { /* gone */ } }
    return out;
  }
  return parseLsofCwd(runFn('lsof', ['-nP', '-a', '-d', 'cwd', '-p', pids.join(','), '-F', 'pn']).stdout || '');
}
