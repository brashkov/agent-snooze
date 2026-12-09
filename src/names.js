// Where a tab's name can come from, best first:
//   1. the terminal's own tab name (cmux customTitle, set when the user renamed the tab)
//   2. Claude's /rename name, stored in the transcript as {"type":"custom-title","customTitle":...}
//   3. the caller's current label
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normTty } from './tty.js';

export const cmuxSessionFile = (env = process.env) =>
  env.AGENT_SNOOZE_CMUX_SESSION_FILE || path.join(os.homedir(), 'Library', 'Application Support', 'cmux', 'session-com.cmuxterm.app.json');

/** The user's own cmux tab name for this tty, or null. Reads cmux's saved session file (may be minutes stale). */
export function cmuxTabName(tty, env = process.env) {
  const want = normTty(tty);
  if (!want) return null;
  let j;
  try { j = JSON.parse(fs.readFileSync(cmuxSessionFile(env), 'utf8')); } catch { return null; }
  for (const w of j?.windows ?? []) {
    for (const ws of w?.tabManager?.workspaces ?? []) {
      for (const p of ws?.panels ?? []) {
        if (normTty(p?.ttyName) === want && typeof p.customTitle === 'string' && p.customTitle.trim()) return p.customTitle.trim();
      }
    }
  }
  return null;
}

/** Every terminal panel in cmux's saved session file: Map tty -> { customTitle, directory }. Empty when unreadable. */
export function cmuxPanels(env = process.env) {
  const out = new Map();
  let j;
  try { j = JSON.parse(fs.readFileSync(cmuxSessionFile(env), 'utf8')); } catch { return out; }
  for (const w of j?.windows ?? []) for (const ws of w?.tabManager?.workspaces ?? []) for (const p of ws?.panels ?? []) {
    const tty = normTty(p?.ttyName);
    if (!tty) continue;
    out.set(tty, {
      customTitle: typeof p.customTitle === 'string' && p.customTitle.trim() ? p.customTitle.trim() : null,
      directory: typeof p.directory === 'string' && p.directory ? p.directory : null,
    });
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
