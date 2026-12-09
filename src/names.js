// Where a tab's name can come from, best first:
//   1. the terminal's own tab name (cmux customTitle, set when the user renamed the tab; from the live-verified pane)
//   2. Claude's /rename name, stored in the transcript as {"type":"custom-title","customTitle":...}
//   3. the caller's current label
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const cmuxSessionFile = (env = process.env) =>
  env.AGENT_SNOOZE_CMUX_SESSION_FILE || path.join(os.homedir(), 'Library', 'Application Support', 'cmux', 'session-com.cmuxterm.app.json');

/**
 * Every terminal panel in cmux's saved session file, keyed by panel id (= the surface UUID, upper case):
 * { customTitle, title, directory }. Empty when unreadable.
 * NEVER key this by tty: the file keeps the tty a tab had before a cmux relaunch, and ttys are reused (0.3.0 bug).
 * Only use it after the surface was identified live (process environment).
 */
export function cmuxPanelsById(env = process.env) {
  const out = new Map();
  let j;
  try { j = JSON.parse(fs.readFileSync(cmuxSessionFile(env), 'utf8')); } catch { return out; }
  const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  for (const w of j?.windows ?? []) for (const ws of w?.tabManager?.workspaces ?? []) for (const p of ws?.panels ?? []) {
    if (typeof p?.id !== 'string' || !p.id) continue;
    out.set(p.id.toUpperCase(), { customTitle: str(p.customTitle), title: str(p.title), directory: str(p.directory) });
  }
  return out;
}

/** Claude's /rename name for a session: the last custom-title line of its transcript, or null. */
export function claudeRenameName(file) {
  if (!file) return null;
  let text;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 4 * 1024 * 1024); // renames are re-appended, so the tail is enough
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      text = buf.toString('utf8');
    } finally { fs.closeSync(fd); }
  } catch { return null; }
  let name = null;
  for (const line of text.split('\n')) {
    if (!line.includes('"custom-title"')) continue;
    try { const j = JSON.parse(line); if (j.type === 'custom-title' && typeof j.customTitle === 'string' && j.customTitle.trim()) name = j.customTitle.trim(); } catch { /* partial line */ }
  }
  return name;
}

/** Pick the label: terminal tab name, then /rename name, then fallback. Returns { label, tabName }. */
export function pickLabel({ tabName, renameName, fallback }) {
  return { label: tabName || renameName || fallback, tabName: tabName || null };
}
