// cmux connector (manaflow-ai cmux).
//
// 0.4.0: with a cmux that has `agent hibernate <surface>`, cmux tabs are handed to cmux's own Agent Hibernation
// (`hibernate` / `wake` below, used by park.js `cmuxPlan`): cmux kills, shows its placeholder + Resume button and
// resumes on tab visit. The resume-binding clearing, typed wait line and rename-tab below are the FALLBACK for older
// cmux versions only (detected from offline `--help`).
//
// WHICH TAB A SESSION RUNS IN (0.3.2):
//   Only from live process data. Every process cmux starts in a tab carries that tab's CMUX_SURFACE_ID (a UUID)
//   and CMUX_WORKSPACE_ID in its environment (macOS: `ps axeww`). That is the tab the process really runs in.
//   NOT from ttys reported by cmux: in 0.3.0 the tty -> tab mapping came from `cmux tree --json` / cmux's saved
//   session file, which keep the tty a restored tab had BEFORE a cmux relaunch. ttys are reused, so a new test tab
//   on ttys050 matched Boris's restored "App Idea" tab (saved as ttys050, really on ttys041), and agent-snooze cleared
//   that tab's resume binding and typed the wait line into the claude running there.
//   The tree and the saved file only supply a tab NAME/cwd, looked up by the surface UUID, never by tty.
//
// HARD RULE: before any action on a tab (clear the resume binding, type) `verifyPane` re-reads the process table:
//   the surface must live on exactly the pane's tty, no other surface may claim that tty, and (when given) the
//   session's own process must carry that surface id. Any doubt -> nothing is done to the tab (`ABORT-PARK: cannot
//   verify cmux tab`), the caller falls back to the TTY message.
//
// On by default since 0.3.3 (0.3.2 surface-id matching verified live). Opt out with AGENT_SNOOZE_DISABLE_CMUX=1.
// Socket limit: cmux's socket defaults to mode "cmuxOnly": only processes spawned INSIDE a cmux terminal may
// connect. From anywhere else every call fails with "Broken pipe". So available() is true only inside cmux
// (or with CMUX_SOCKET_MODE=allowAll + AGENT_SNOOZE_CMUX_ALLOW_ALL=1); otherwise one log hint + TTY fallback.
import { run as defaultRun } from '../proc.js';
import { normTty } from '../tty.js';
import { cmuxPanelsById } from '../names.js';
import { SHELLS } from '../config.js';
import { makeLogger } from '../log.js';
import { which } from './which.js';

const bin = (env) => env.AGENT_SNOOZE_CMUX || which('cmux', ['/Applications/cmux.app/Contents/Resources/bin', '/opt/homebrew/bin', '/usr/local/bin'], env);

export const HINT = 'cmux is running but agent-snooze was not started from a cmux tab (its socket only accepts its own tabs): run from a cmux tab. Falling back to the 💤 message in the tab (set CMUX_SOCKET_MODE=allowAll in cmux and AGENT_SNOOZE_CMUX_ALLOW_ALL=1 to run from elsewhere)';
export const VERIFY_FAIL = 'ABORT-PARK: cannot verify cmux tab';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s) => typeof s === 'string' && UUID_RE.test(s);
const U = (s) => String(s).toUpperCase();

export function insideCmux(env) {
  return !!(env.CMUX_SURFACE_ID || env.CMUX_WORKSPACE_ID || env.AGENT_SNOOZE_CMUX_ALLOW_ALL);
}

/** CMUX_SURFACE_ID / CMUX_WORKSPACE_ID from a `ps eww` command line (environment follows argv, so the last one wins). */
export function cmuxEnvOf(line) {
  const last = (name) => {
    const re = new RegExp(`(?:^|\\s)${name}=([0-9A-Fa-f-]{36})(?=\\s|$)`, 'g');
    let m, v = null;
    while ((m = re.exec(String(line || '')))) v = m[1];
    return v && isUuid(v) ? U(v) : null;
  };
  return { surface: last('CMUX_SURFACE_ID'), workspace: last('CMUX_WORKSPACE_ID') };
}

/**
 * Live map of cmux surfaces from the process table: surface UUID -> { ttys:Set, procs:[{pid,tty,name,derived}], workspace }.
 * macOS hides the environment of tab shells (they descend from the setuid `login`), but their children (claude, node,
 * any command) show it. So a shell joins a surface only as the same-tty ANCESTOR of a process that carries the id
 * (children inherit the env: the parent ran in that tab). Processes without a tty are ignored.
 * The map also has `.all`: Map pid -> { pid, ppid, tty, name, surface } for every process with a tty.
 * Returns null when ps fails (callers then trust nothing).
 */
export function scanSurfaces({ run = defaultRun, env = process.env } = {}) {
  const r = run('ps', ['axeww', '-o', 'pid=,ppid=,tty=,command='], { env, timeout: 20_000 });
  if (!r?.ok) return null;
  const all = new Map();
  for (const line of String(r.stdout).split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const tty = normTty(m[3]);
    if (!tty) continue;
    const { surface, workspace } = cmuxEnvOf(m[4]);
    const name = (m[4].trim().split(/\s+/)[0] || '').split('/').pop().replace(/^-/, '');
    all.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), tty, name, surface, workspace });
  }
  const map = new Map();
  const add = (surface, p, derived) => {
    const e = map.get(surface) || { ttys: new Set(), procs: [], workspace: null };
    if (e.procs.some((x) => x.pid === p.pid)) return;
    e.ttys.add(p.tty);
    e.procs.push({ pid: p.pid, tty: p.tty, name: p.name, derived });
    if (p.workspace && !e.workspace) e.workspace = p.workspace;
    map.set(surface, e);
  };
  for (const p of all.values()) if (p.surface) add(p.surface, p, false);
  for (const p of all.values()) {
    if (!p.surface) continue;
    // same-tty ancestors without a visible env belong to the same tab
    for (let q = all.get(p.ppid), n = 0; q && q.tty === p.tty && n < 50; q = all.get(q.ppid), n++) {
      if (q.surface) break;
      add(p.surface, q, true);
    }
  }
  map.all = all;
  return map;
}

/** The cmux surface a process runs in (its own environment), or null. */
export function surfaceOfPid(pid, { run = defaultRun, env = process.env } = {}) {
  const r = run('ps', ['eww', '-o', 'command=', '-p', String(pid)], { env });
  return r?.ok ? cmuxEnvOf(r.stdout).surface : null;
}

/**
 * Names and cwd from `cmux tree --json`, keyed ONLY by a surface's own UUID (`id`/`uuid` on the node itself).
 * Nothing is inherited from parent nodes and no tty in the tree is used.
 */
export function treeInfo(json) {
  let j;
  try { j = typeof json === 'string' ? JSON.parse(json) : json; } catch { return new Map(); }
  const out = new Map();
  const walk = (n) => {
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (!n || typeof n !== 'object') return;
    const id = [n.id, n.uuid, n.surface_id, n.surfaceId].find(isUuid);
    const isSurface = (typeof n.ref === 'string' && n.ref.startsWith('surface:')) || n.type === 'terminal';
    if (id && isSurface && !out.has(U(id))) {
      const custom = [n.customTitle, n.custom_title].find((v) => typeof v === 'string' && v.trim());
      const dir = [n.directory, n.cwd, n.currentDirectory, n.current_directory].find((v) => typeof v === 'string' && v);
      out.set(U(id), {
        ref: typeof n.ref === 'string' ? n.ref : null,
        title: typeof n.title === 'string' && n.title ? n.title : null,
        tabName: custom ? custom.trim() : null,
        cwd: dir || null,
      });
    }
    for (const v of Object.values(n)) if (v && typeof v === 'object') walk(v);
  };
  walk(j);
  return out;
}

/**
 * Build panes from live data. A surface becomes a pane only if its processes sit on exactly one tty and no other
 * surface claims that tty (a tmux/herdr server started from a cmux tab passes its CMUX_SURFACE_ID to panes on other
 * ttys: such surfaces are ambiguous and skipped). When the tree lists surface UUIDs, a surface must be in it.
 */
export function buildPanes(surfaces, { tree = new Map(), saved = new Map() } = {}) {
  const panes = [];
  if (!surfaces) return panes;
  const ttyOwners = new Map();
  for (const [id, e] of surfaces) for (const t of e.ttys) ttyOwners.set(t, (ttyOwners.get(t) || 0) + 1);
  for (const [id, e] of surfaces) {
    if (e.ttys.size !== 1) continue;
    const [tty] = e.ttys;
    if (ttyOwners.get(tty) !== 1) continue;
    if (tree.size && !tree.has(id)) continue;
    const t = tree.get(id), s = saved.get(id);
    const shells = e.procs.filter((p) => SHELLS.includes(p.name)).map((p) => p.pid);
    const shellPid = shells.length ? Math.min(...shells) : null;
    const tabName = t?.tabName || s?.customTitle || null;
    const cwd = t?.cwd || (!shellPid && s?.directory) || null;
    panes.push({
      connector: 'cmux', id, tty, shellPid, foregroundPid: null, current: null,
      label: tabName || t?.title || s?.title || t?.ref || id.slice(0, 8), busy: null,
      ...(t?.ref ? { ref: t.ref } : {}),
      ...(e.workspace ? { workspace: e.workspace } : {}),
      ...(tabName ? { tabName } : {}),
      ...(cwd ? { cwd } : {}),
    });
  }
  return panes;
}

/**
 * Prove the pane is the tab we think it is, from a fresh process table. pid: the session's process, when alive.
 * Returns { ok: true } or { ok: false, why }.
 */
const AGENT_NAMES = /^(claude|codex|node|bun|deno|gemini|cursor-agent|opencode|amp|droid|copilot|qodercli|kiro-cli|grok|kimi)$/i;

export function verifyPane(pane, { run = defaultRun, env = process.env, pid = null, forTyping = false } = {}) {
  if (!pane || pane.connector !== 'cmux') return { ok: false, why: 'not a cmux tab' };
  if (!isUuid(pane.id)) return { ok: false, why: `tab id ${pane.id} is not a live surface id` };
  const tty = normTty(pane.tty);
  if (!tty) return { ok: false, why: 'tab has no tty' };
  const map = scanSurfaces({ run, env });
  if (!map) return { ok: false, why: 'could not read the process table' };
  const id = U(pane.id);
  for (const [other, o] of map) if (other !== id && o.ttys.has(tty)) return { ok: false, why: `${tty} is used by surface ${other}` };
  const e = map.get(id);
  if (e && (e.ttys.size !== 1 || !e.ttys.has(tty))) return { ok: false, why: `surface ${id} is on ${[...e.ttys].join(',')}, not ${tty}` };
  if (!e) {
    // After the agent exits, the tab's shell may be the only process left, and macOS hides its env. Then the shell
    // proven at listing time (ancestor of a process that carried this id) must still be alive on the same tty.
    const sh = pane.shellPid ? map.all.get(Number(pane.shellPid)) : null;
    if (!(forTyping && sh && sh.tty === tty && SHELLS.includes(sh.name))) return { ok: false, why: `no process proves surface ${id} is on ${tty}` };
  } else if (pane.shellPid && !e.procs.some((p) => p.pid === Number(pane.shellPid))) {
    return { ok: false, why: `shell ${pane.shellPid} is not in surface ${id}` };
  }
  if (forTyping) {
    // What runs on THIS tab right now, not on a tty derived from the session.
    const agent = [...map.all.values()].find((p) => p.tty === tty && AGENT_NAMES.test(p.name));
    if (agent) return { ok: false, why: `${agent.name} pid ${agent.pid} runs in surface ${id}` };
    if (![...map.all.values()].some((p) => p.tty === tty && SHELLS.includes(p.name))) return { ok: false, why: `no shell runs in surface ${id}` };
  }
  if (pid != null) {
    const s = surfaceOfPid(pid, { run, env });
    if (s !== id) return { ok: false, why: `pid ${pid} runs in surface ${s || 'none'}, not ${id}` };
  }
  return { ok: true };
}

const where = (pane) => ['--surface', pane.id, ...(isUuid(pane.workspace) ? ['--workspace', pane.workspace] : [])];

// ---------- cmux native Agent Hibernation (0.4.0) ----------
// With a cmux that has `agent hibernate <surface>` (socket `agent.hibernate`), agent-snooze no longer kills cmux agents
// itself: cmux runs its own checks (off screen, idle, no unsent input, no background work), snapshots the transcript,
// kills the agent, shows its placeholder with a Resume button and resumes the agent when the tab is visited.
// Older cmux (e.g. 0.64.13: only `agent-hibernation on|off`): the 0.3.x kill + wait-line path stays as a fallback.

/** Refusal codes cmux returns (AgentHibernationManualRefusal / AgentHibernationWakeRefusal). */
export const HIBERNATE_CODES = ['surface_not_found', 'not_restorable', 'already_hibernated', 'not_running', 'visible',
  'agent_busy', 'lifecycle_unknown', 'recently_active', 'unconfirmed_input', 'process_scope_unsafe', 'teardown_in_progress',
  'teardown_refused', 'not_hibernated', 'resume_unavailable', 'invalid_params'];

const supportCache = new WeakMap(); // run fn -> Map(bin -> support|null)
/** Test hook: forget what `hibernateSupport` found. */
export function resetHibernateSupport() { supportCache.delete(defaultRun); }

/**
 * Does this cmux CLI have per-tab hibernation? Read from offline `--help` text (works outside cmux).
 * Returns { hibernate: [...argv prefix], wake: [...argv prefix] } or null.
 * 0.4.1: OFF by default (cmux refused real sessions as process_scope_unsafe); the plain snooze path is used.
 * Opt in with AGENT_SNOOZE_CMUX_HIBERNATE=1.
 */
export function hibernateSupport({ run = defaultRun, env = process.env } = {}) {
  if (env.AGENT_SNOOZE_CMUX_HIBERNATE !== '1' || env.AGENT_SNOOZE_CMUX_NO_HIBERNATE === '1') return null;
  const b = bin(env);
  if (!b) return null;
  let m = supportCache.get(run);
  if (!m) { m = new Map(); supportCache.set(run, m); }
  if (m.has(b)) return m.get(b);
  const text = (args) => { const r = run(b, args, { env, timeout: 10_000 }); return `${r?.stdout || ''}\n${r?.stderr || ''}`; };
  const known = (t) => !/unknown command/i.test(t);
  let s = null;
  const a = text(['agent', 'hibernate', '--help']);
  if (known(a) && /hibernate/i.test(a) && /surface/i.test(a)) s = { hibernate: ['agent', 'hibernate'], wake: ['agent', 'wake'] };
  else {
    const h = text(['agent-hibernation', '--help']);
    if (known(h) && /hibernate\s*\|\s*wake|agent-hibernation\s+hibernate/i.test(h)) s = { hibernate: ['agent-hibernation', 'hibernate'], wake: ['agent-hibernation', 'wake'] };
  }
  m.set(b, s);
  return s;
}

/**
 * Parse a `cmux agent hibernate|wake <uuid> --json` result. Success: exit 0 and (JSON `hibernated|woke: true` or the
 * plain "OK hibernated|woke" line). Anything else is a refusal: { ok: false, code, reason }.
 */
export function parseHibernateResult(r, kind = 'hibernate') {
  const flag = kind === 'wake' ? 'woke' : 'hibernated';
  const out = String(r?.stdout || '').trim(), err = String(r?.stderr || '').trim();
  const json = (s) => { try { return JSON.parse(s); } catch { const i = s.indexOf('{'); if (i < 0) return null; try { return JSON.parse(s.slice(i)); } catch { return null; } } };
  const j = json(out) || json(err);
  const res = j?.result && typeof j.result === 'object' ? j.result : j;
  if (r?.ok && (res?.[flag] === true || (!j && new RegExp(`^OK ${kind === 'wake' ? 'woke' : 'hibernated'}\\b`, 'm').test(out)))) return { ok: true };
  const e = j?.error && typeof j.error === 'object' ? j.error : null;
  const all = `${out}\n${err}`;
  const code = (typeof e?.code === 'string' && e.code) || HIBERNATE_CODES.find((c) => new RegExp(`(^|[^a-z_])${c}([^a-z_]|$)`).test(all)) || null;
  const firstLine = (s) => s.split('\n').map((l) => l.trim()).find(Boolean) || '';
  let msg = (typeof e?.message === 'string' && e.message) || firstLine(err) || firstLine(out) || (r?.ok ? `cmux did not confirm ${kind}` : `cmux exited with an error`);
  msg = msg.replace(/^error:\s*/i, '').slice(0, 200);
  const reason = code && !msg.includes(code) ? `${code}: ${msg}` : msg;
  return { ok: false, code, reason };
}

let hinted = false;

export default {
  name: 'cmux',
  canType: true,

  /** Never launches cmux and never connects from outside it (the call would just break the pipe). */
  available({ run = defaultRun, env = process.env } = {}) {
    if (!bin(env)) return false;
    if (env.AGENT_SNOOZE_DISABLE_CMUX === '1') return false;
    // Opt-in until the 0.3.2 live tests pass (0.3.0 acted on the wrong tab).
    if (insideCmux(env)) return true;
    if (!hinted && run('pgrep', ['-x', 'cmux'], { env }).ok) { hinted = true; makeLogger({ mode: 'WARN', env })(HINT); }
    return false;
  },

  listPanes({ run = defaultRun, env = process.env } = {}) {
    const b = bin(env);
    if (!b) return [];
    const surfaces = scanSurfaces({ run, env });
    if (!surfaces?.size) return [];
    let r = run(b, ['tree', '--all', '--json'], { env, timeout: 20_000 });
    if (!r.ok) r = run(b, ['tree', '--json'], { env, timeout: 20_000 });
    return buildPanes(surfaces, { tree: r.ok ? treeInfo(r.stdout) : new Map(), saved: cmuxPanelsById(env) });
  },

  /** park.js calls this before acting on the tab, with the session's pid. */
  verify(pane, ctx = {}) { return verifyPane(pane, ctx); },

  atShell(pane, { run = defaultRun, env = process.env } = {}) {
    if (!pane.tty) return false;
    const r = run('ps', ['-t', pane.tty.replace('/dev/', ''), '-o', 'stat=,comm='], { env });
    if (!r.ok) return false;
    const fg = r.stdout.split('\n').map((l) => /^\s*(\S+)\s+(.+)$/.exec(l)).filter((m) => m && m[1].includes('+'))
      .map((m) => m[2].trim().split('/').pop().replace(/^-/, ''));
    return fg.length > 0 && fg.every((n) => SHELLS.includes(n));
  },

  /**
   * FALLBACK (cmux without `agent hibernate`). Called right before the agent gets SIGTERM: clear the tab's resume binding so cmux does not restart the agent
   * (0.2.4 incident). Verified first; on doubt nothing is cleared.
   * We do NOT `surface resume set --shell <wait line>`: CLI-set commands need the user's approval to auto-run.
   */
  beforeClose(pane, { run = defaultRun, env = process.env, pid = null } = {}) {
    const b = bin(env);
    if (!b) return null;
    const v = verifyPane(pane, { run, env, pid });
    if (!v.ok) return `WARN ${VERIFY_FAIL} (${v.why}); resume binding left alone`;
    const r = run(b, ['surface', 'resume', 'clear', ...where(pane)], { env, timeout: 20_000 });
    return r.ok ? 'cleared the cmux resume binding so cmux does not restart the agent'
      : `WARN could not clear the cmux resume binding (${(r.stderr || '').trim().slice(0, 120)}); the typing gate still applies`;
  },

  relaunchHint: 'cmux started the agent again in that tab by itself, so nothing was typed into it. '
    + 'cmux restarts agents in tabs it restored (Settings > Terminal > Resume Agent Sessions on Reopen, '
    + 'or terminal.autoResumeAgentSessions in cmux.json). Turn that off, or use cmux\'s own `cmux agent hibernate <surface>` for that tab.',

  /**
   * cmux native hibernation of the verified tab. cmux runs every safety check itself and refuses with a reason.
   * Never called on an unverified tab. Returns { ok } or { ok: false, code, reason }.
   */
  hibernate(pane, { run = defaultRun, env = process.env, pid = null } = {}) {
    const s = hibernateSupport({ run, env });
    if (!s) return { ok: false, code: 'unsupported', reason: 'this cmux has no `agent hibernate`' };
    const v = verifyPane(pane, { run, env, pid });
    if (!v.ok) return { ok: false, code: 'unverified', reason: `${VERIFY_FAIL} (${v.why})` };
    // UUID only: a ref (surface:3) or index would be resolved by cmux against the caller's workspace.
    return parseHibernateResult(run(bin(env), [...s.hibernate, U(pane.id), '--json'], { env, timeout: 130_000 }), 'hibernate');
  },

  /** `cmux agent wake <uuid>`: resume a hibernated tab in place (no focus change). */
  wake(surfaceId, { run = defaultRun, env = process.env } = {}) {
    if (!isUuid(surfaceId)) return { ok: false, code: 'invalid_params', reason: `no surface id on the record (${surfaceId})` };
    const s = hibernateSupport({ run, env });
    if (!s) return { ok: false, code: 'unsupported', reason: 'this cmux has no `agent wake`' };
    return parseHibernateResult(run(bin(env), [...s.wake, U(surfaceId), '--json'], { env, timeout: 40_000 }), 'wake');
  },

  /** Verified right before sending: this surface (by its env id) lives on exactly pane.tty, runs a shell and no agent. */
  typeLine(pane, text, { run = defaultRun, env = process.env } = {}) {
    const v = verifyPane(pane, { run, env, forTyping: true });
    if (!v.ok) return { ok: false, error: `${VERIFY_FAIL} (${v.why})`, unverified: true };
    const b = bin(env);
    const a = run(b, ['send', ...where(pane), '--', text], { env, timeout: 20_000 });
    if (!a.ok) return { ok: false, error: a.stderr.trim() };
    const e = run(b, ['send-key', ...where(pane), 'enter'], { env, timeout: 20_000 });
    return e.ok ? { ok: true } : { ok: false, error: e.stderr.trim() };
  },
};
