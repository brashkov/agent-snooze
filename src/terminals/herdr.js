// Herdr connector (herdr-core / hc CLI).
// `ls --json` lists terminals; `get <t> --json` gives the shell pid, the foreground program and an agent status.
// The tty is not in the JSON, so it comes from the shell pid via ps.
import path from 'node:path';
import { run as defaultRun } from '../proc.js';
import { SHELLS } from '../config.js';
import { which } from './which.js';

const bin = (env) => env.AGENT_SNOOZE_HERDR || which('herdr-core', ['~/.local/bin'], env);
// The desktop app's CLI. Tab names live in the app (not in herdr-core, whose labels are never shown),
// so the 💤 tab mark goes through `herdr-app do tab.rename`.
const appBin = (env) => env.AGENT_SNOOZE_HERDR_APP || which('herdr-app', ['~/.local/bin'], env);
export const ZZ = '💤 ';

// Inside a Herdr terminal these make `send` wrap text in an <hc from=..> tag. Plain typing needs them gone.
function plainEnv(env) {
  const e = { ...env };
  delete e.HC_TERMINAL_ID;
  delete e.HC_SCOPE;
  return e;
}

const prog = (argv) => path.basename((argv && argv[0]) || '').replace(/^-/, '');

/** Local live terminal addresses from `ls --json` (remote ones look like "machine/t3"). */
export function parseHerdrLs(json) {
  let j;
  try { j = typeof json === 'string' ? JSON.parse(json) : json; } catch { return []; }
  return (j?.terminals || []).filter((t) => t.state === 'live' && !String(t.address).includes('/')).map((t) => t.address);
}

/** One pane from `get <t> --json` plus the ps table (for the tty). */
export function herdrPaneFromGet(json, procs) {
  let d;
  try { d = typeof json === 'string' ? JSON.parse(json) : json; } catch { return null; }
  if (!d?.address || d.state !== 'live') return null;
  const fg = d.foreground || null;
  const st = d.status?.state ?? null;
  const shellPid = d.pid ?? null;
  const tty = (shellPid && procs.get(shellPid)?.tty) || (fg?.pid && procs.get(fg.pid)?.tty) || null;
  return {
    connector: 'herdr',
    id: d.address,
    shellPid,
    foregroundPid: fg?.pid ?? null,
    current: fg ? prog(fg.argv) : null,
    tty,
    cwd: fg?.cwd || d.cwd || null,
    tabId: d.labels?.['herdr.tab'] || null,
    label: d.labels?.where || d.title || d.address,
    busy: st && !['idle', 'done'].includes(st) ? `herdr status "${st}"` : null,
  };
}

/** Tabs from `herdr-app ls` (JSON): [{ id, name, terminals: [address...] }]. */
export function parseAppTabs(json) {
  let j;
  try { j = typeof json === 'string' ? JSON.parse(json) : json; } catch { return []; }
  return (j?.spaces || []).flatMap((sp) => (sp.tabs || []).map((t) => ({ id: t.id, name: t.name ?? null, terminals: (t.terminals || []).map((x) => x.terminal) })));
}
function appTabs(run, env) {
  const a = appBin(env);
  if (!a) return null;
  const r = run(a, ['ls'], { env, timeout: 10_000 });
  return r.ok ? parseAppTabs(r.stdout) : null;
}
function renameTab(run, env, id, name) {
  return run(appBin(env), ['do', 'tab.rename', '--id', id, '--name', name], { env, timeout: 10_000 }).ok;
}

function get(b, t, run, env) {
  const r = run(b, ['get', t, '--json'], { env: plainEnv(env), timeout: 20_000 });
  return r.ok ? r.stdout : null;
}

export default {
  name: 'herdr',
  canType: true,

  available({ env = process.env } = {}) { return !!bin(env); },

  listPanes({ run = defaultRun, env = process.env, procs } = {}) {
    const b = bin(env);
    if (!b) return [];
    const r = run(b, ['ls', '--json'], { env: plainEnv(env), timeout: 20_000 });
    if (!r.ok) return [];
    const panes = [];
    for (const t of parseHerdrLs(r.stdout)) {
      const out = get(b, t, run, env);
      const p = out && herdrPaneFromGet(out, procs);
      if (p) panes.push(p);
    }
    return panes;
  },

  atShell(pane, { run = defaultRun, env = process.env } = {}) {
    const out = get(bin(env), pane.id, run, env);
    if (!out) return false;
    let d;
    try { d = JSON.parse(out); } catch { return false; }
    if (d.state !== 'live') return false;
    return !d.foreground || SHELLS.includes(prog(d.foreground.argv));
  },

  /**
   * Prefix the pane's tab name with 💤 (only a named tab that holds just this terminal; an unnamed tab
   * would need an empty name to restore, which makes the app ask the person). Returns the mark or null.
   */
  mark(pane, rec, { run = defaultRun, env = process.env } = {}) {
    let tabId = pane.tabId;
    if (!tabId) {
      const out = get(bin(env), pane.id, run, env);
      try { tabId = JSON.parse(out).labels?.['herdr.tab']; } catch { return null; }
    }
    const tab = tabId && appTabs(run, env)?.find((t) => t.id === tabId);
    if (!tab || !tab.name || tab.terminals.length !== 1 || tab.terminals[0] !== pane.id) return null;
    const orig = tab.name.startsWith(ZZ) ? tab.name.slice(ZZ.length) : tab.name;
    if (!orig) return null;
    const shown = ZZ + orig;
    if (tab.name !== shown && !renameTab(run, env, tabId, shown)) return null;
    return { kind: 'herdr-tab', tabId, orig, shown };
  },

  /** Restore the tab name, unless someone renamed it meanwhile. */
  unmark(paneRef, mark, { run = defaultRun, env = process.env } = {}) {
    if (mark?.kind !== 'herdr-tab') return false;
    const tab = appTabs(run, env)?.find((t) => t.id === mark.tabId);
    if (!tab || tab.name !== mark.shown) return false;
    return renameTab(run, env, mark.tabId, mark.orig);
  },

  typeLine(pane, text, { run = defaultRun, env = process.env } = {}) {
    const r = run(bin(env), ['send', pane.id, text], { env: plainEnv(env), timeout: 20_000 });
    return r.ok ? { ok: true } : { ok: false, error: r.stderr.trim() };
  },
};
