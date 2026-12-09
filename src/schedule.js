// `agent-snooze schedule on|off|status`: a daily `agent-snooze --apply --days N` at 10:00.
// macOS: a LaunchAgent (~/Library/LaunchAgents/dev.agent-snooze.daily.plist). launchd runs a
// StartCalendarInterval job it missed while the Mac slept as soon as it wakes (not after power-off).
// Linux: prints a crontab line (cron does not catch up; use anacron or a systemd timer for that).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BIN } from './invoke.js';
import { stateDir } from './config.js';
import { run as defaultRun } from './proc.js';

export const LABEL = 'dev.agent-snooze.daily';
export const plistPath = (home = os.homedir()) => path.join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`);

const x = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** The command the job runs: absolute node + script, so it works from launchd's bare environment. */
export function jobArgv({ days = 3, execPath = process.execPath, bin = BIN } = {}) {
  return [execPath, bin, '--apply', '--days', String(days)];
}

/** Pure: the plist text. */
export function plistText({ days = 3, hour = 10, minute = 0, execPath = process.execPath, bin = BIN, env = process.env } = {}) {
  const dir = stateDir(env);
  const vars = { PATH: env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin' };
  if (env.AGENT_SNOOZE_HOME) vars.AGENT_SNOOZE_HOME = env.AGENT_SNOOZE_HOME;
  const args = jobArgv({ days, execPath, bin }).map((a) => `    <string>${x(a)}</string>`).join('\n');
  const envXml = Object.entries(vars).map(([k, v]) => `    <key>${x(k)}</key>\n    <string>${x(v)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>${hour}</integer>
    <key>Minute</key>
    <integer>${minute}</integer>
  </dict>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
  <key>StandardOutPath</key>
  <string>${x(path.join(dir, 'daily.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${x(path.join(dir, 'daily.err.log'))}</string>
  <key>RunAtLoad</key>
  <false/>
</dict>
</plist>
`;
}

/** Pure: the crontab line for Linux and other cron systems. */
export function cronLine({ days = 3, execPath = process.execPath, bin = BIN, env = process.env } = {}) {
  const log = path.join(stateDir(env), 'daily.log');
  return `0 10 * * * ${jobArgv({ days, execPath, bin }).map(shq).join(' ')} >> ${shq(log)} 2>&1`;
}

export function schedule(sub, { days = 3, platform = process.platform, run = defaultRun, env = process.env, home = os.homedir(), out = console.log } = {}) {
  if (platform !== 'darwin') {
    if (sub === 'on' || sub === 'status') {
      out(`No launchd here. Add this line with \`crontab -e\` (runs daily at 10:00; cron does not catch up after sleep):\n\n${cronLine({ days, env })}\n`);
      return 0;
    }
    if (sub === 'off') { out('Remove the agent-snooze line with `crontab -e`.'); return 0; }
    return 2;
  }
  const file = plistPath(home);
  const domain = `gui/${process.getuid()}`;
  const loaded = () => run('launchctl', ['print', `${domain}/${LABEL}`]).ok;
  if (sub === 'on') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.mkdirSync(stateDir(env), { recursive: true });
    fs.writeFileSync(file, plistText({ days, env }));
    run('launchctl', ['bootout', `${domain}/${LABEL}`]); // reload if it was there
    const r = run('launchctl', ['bootstrap', domain, file]);
    if (!r.ok && !loaded()) { out(`Wrote ${file} but launchctl failed: ${r.stderr.trim()}`); return 1; }
    out(`Scheduled: agent-snooze --apply --days ${days} every day at 10:00 (runs on wake if the Mac slept through it).\n  ${file}\n  log: ${path.join(stateDir(env), 'daily.log')}`);
    return 0;
  }
  if (sub === 'off') {
    run('launchctl', ['bootout', `${domain}/${LABEL}`]);
    try { fs.unlinkSync(file); } catch { /* not there */ }
    out('Daily run removed.');
    return 0;
  }
  if (sub === 'status') {
    const exists = fs.existsSync(file);
    const on = exists && loaded();
    out(on ? `on: daily at 10:00 (${file})` : exists ? `installed but not loaded: ${file} (run: agent-snooze schedule on)` : 'off');
    if (exists) {
      const m = /<string>--days<\/string>\s*<string>(\d+)<\/string>/.exec(fs.readFileSync(file, 'utf8'));
      if (m) out(`  --days ${m[1]}`);
      const log = path.join(stateDir(env), 'daily.log');
      try { const tail = fs.readFileSync(log, 'utf8').trim().split('\n').slice(-3); out(`  last log lines (${log}):\n    ${tail.join('\n    ')}`); } catch { /* no runs yet */ }
    }
    return 0;
  }
  return 2;
}
