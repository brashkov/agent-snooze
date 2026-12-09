import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { newestTimestamp, lastActivity, idleDays } from '../src/idle.js';
import { parsePs, ancestors, descendants } from '../src/proc.js';
import { normTty, ttyKey } from '../src/tty.js';
import { parseTmuxPanes } from '../src/terminals/tmux.js';
import { parseHerdrLs, herdrPaneFromGet } from '../src/terminals/herdr.js';
import { findPane } from '../src/terminals/index.js';
import { parsePidfile, isClaudeProcess } from '../src/agents/claude.js';
import { evaluate, protectedPids, matchesOnly } from '../src/discover.js';
import { hookShellFor, parkMethod } from '../src/park.js';
import { closeProcess } from '../src/close.js';
import { parseArgs } from '../src/cli.js';
import { initSnippet } from '../src/hook.js';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const fx = (f) => fs.readFileSync(path.join(FIX, f), 'utf8');
const procs = parsePs(fx('ps.txt'));
const DAY = 86_400_000;
const NOW = Date.parse('2026-11-18T12:00:00Z');

// ---------- idle parsing ----------
test('newestTimestamp: picks the max, skips partial/invalid lines and non-string timestamps', () => {
  const text = fx('transcript.jsonl');
  assert.equal(newestTimestamp(text), Date.parse('2026-11-12T09:30:00.000Z'));
  assert.equal(newestTimestamp('{"no":"ts"}\n'), null);
  assert.equal(newestTimestamp(''), null);
});

test('lastActivity: reads only the tail and falls back to mtime when no timestamp', () => {
  const r = lastActivity(path.join(FIX, 'transcript.jsonl'));
  assert.deepEqual(r, { ms: Date.parse('2026-11-12T09:30:00.000Z'), source: 'transcript' });
  // tail smaller than the last lines: only the newest lines are parsed
  const tail = lastActivity(path.join(FIX, 'transcript.jsonl'), 120);
  assert.equal(tail.source, 'transcript');
  const tmp = path.join(os.tmpdir(), `as-${process.pid}.jsonl`);
  fs.writeFileSync(tmp, '{"type":"x"}\n');
  assert.equal(lastActivity(tmp).source, 'mtime');
  fs.unlinkSync(tmp);
  assert.equal(lastActivity('/nonexistent/file.jsonl'), null);
  assert.equal(idleDays(NOW - 3 * DAY, NOW), 3);
});

// ---------- process table + tty ----------
test('parsePs + ancestors/descendants', () => {
  assert.equal(procs.get(301).name, 'claude');
  assert.equal(procs.get(200).name, 'zsh');
  assert.equal(procs.get(200).tty, '/dev/ttys001');
  assert.equal(procs.get(600).tty, '/dev/pts/7');
  assert.equal(procs.get(1).tty, null);
  assert.deepEqual([...ancestors(procs, 202)], [202, 201, 200, 100]);
  assert.deepEqual([...descendants(procs, 501)].sort(), [510, 511]);
});

test('normTty / ttyKey', () => {
  assert.equal(normTty('ttys055'), '/dev/ttys055');
  assert.equal(normTty('s055'), '/dev/ttys055');
  assert.equal(normTty('/dev/pts/3'), '/dev/pts/3');
  assert.equal(normTty('??'), null);
  assert.equal(normTty('not a tty'), null);
  assert.equal(ttyKey('pts/3'), 'pts_3');
  assert.equal(ttyKey('/dev/ttys002'), 'ttys002');
});

// ---------- connectors: parsing + mapping ----------
test('tmux: parse list-panes', () => {
  const panes = parseTmuxPanes(fx('tmux-panes.txt'));
  assert.equal(panes.length, 3);
  assert.deepEqual(panes[0], { connector: 'tmux', id: '%0', shellPid: 300, tty: '/dev/ttys002', current: 'claude', label: 'work:0.0', cwd: null, busy: null });
  assert.equal(parseTmuxPanes('%5\u001f10\u001f/dev/ttys009\u001fzsh\u001fs:1.0\u001f/tmp/x\n')[0].cwd, '/tmp/x');
});

test('herdr: ls keeps local live terminals only; get -> pane with tty from the shell pid', () => {
  assert.deepEqual(parseHerdrLs(fx('herdr-ls.json')), ['t2', 't3']);
  assert.deepEqual(parseHerdrLs('not json'), []);
  const p = herdrPaneFromGet(fx('herdr-get-t2.json'), procs);
  assert.equal(p.id, 't2');
  assert.equal(p.tty, '/dev/ttys001');
  assert.equal(p.foregroundPid, 201);
  assert.equal(p.busy, null);
  assert.equal(p.label, 'Space / Tab A');
  assert.match(herdrPaneFromGet(fx('herdr-get-busy.json'), procs).busy, /working/);
});

test('findPane: foreground pid wins, then tty; no match -> null', () => {
  const panes = [
    herdrPaneFromGet(fx('herdr-get-t2.json'), procs),
    ...parseTmuxPanes(fx('tmux-panes.txt')),
  ];
  assert.equal(findPane({ pid: 201, tty: '/dev/ttys001' }, panes).id, 't2');
  assert.equal(findPane({ pid: 301, tty: '/dev/ttys002' }, panes).id, '%0');
  assert.equal(findPane({ pid: 601, tty: '/dev/pts/7' }, panes).id, '%1');
  assert.equal(findPane({ pid: 401, tty: '/dev/ttys003' }, panes), null);
  assert.equal(findPane({ pid: 999, tty: null }, panes), null);
});

// ---------- claude adapter ----------
test('claude pidfile parsing + process check', () => {
  assert.deepEqual(parsePidfile('{"pid":201,"sessionId":"abc","cwd":"/w","status":"idle","kind":"interactive"}'),
    { pid: 201, sessionId: 'abc', cwd: '/w', status: 'idle', name: null });
  assert.equal(parsePidfile('{"pid":1,"sessionId":"x","kind":"sdk-cli"}'), null);
  assert.equal(parsePidfile('garbage'), null);
  assert.equal(parsePidfile('{"sessionId":"x"}'), null);
  assert.ok(isClaudeProcess(procs.get(201)));
  assert.ok(isClaudeProcess(procs.get(301)));
  assert.ok(!isClaudeProcess(procs.get(302)));
  assert.ok(!isClaudeProcess(undefined));
});

// ---------- decision + safety ----------
function fakeAdapter(lastMs) {
  return {
    name: 'claude',
    statusIdle: (s) => s.status === 'idle',
    lastActivity: (s) => (lastMs[s.pid] == null ? null : { ms: lastMs[s.pid], source: 'transcript' }),
    busyReason: (s) => (s.status && s.status !== 'idle' ? `agent status "${s.status}"` : null),
  };
}
const S = (pid, extra = {}) => ({ agent: 'claude', pid, sessionId: `sess-${pid}-aaaaaaaa`, cwd: '/w', status: 'idle', tty: procs.get(pid)?.tty ?? null, ...extra });

function run(sessions, { selfPid = 9999, selfTty = null, days = 3, only = null, panes = [], last } = {}) {
  const lastMs = last || Object.fromEntries(sessions.map((s) => [s.pid, NOW - 10 * DAY]));
  const p = new Map(procs);
  if (!p.has(selfPid)) p.set(selfPid, { pid: selfPid, ppid: 1, cpu: 0, rssKb: 0, tty: null, name: 'node', comm: 'node' });
  return evaluate({ sessions, panes, procs: p, adapters: { claude: fakeAdapter(lastMs) }, protect: protectedPids(p, selfPid), selfTty, days, only, now: NOW });
}

test('SAFETY: never the session running the tool (agent is an ancestor of the tool)', () => {
  // tool runs as a child shell of claude 201 (pid 202 is its bash tool shell)
  const [r] = run([S(201)], { selfPid: 202 });
  assert.equal(r.ok, false);
  assert.match(r.reason, /running agent-snooze/);
});

test('SAFETY: never a session on the same tty as the tool', () => {
  const [r] = run([S(301)], { selfTty: '/dev/ttys002' });
  assert.equal(r.ok, false);
  assert.match(r.reason, /running agent-snooze/);
});

test('SAFETY: protectedPids walks the whole parent chain', () => {
  const pp = protectedPids(procs, 202);
  for (const pid of [202, 201, 200, 100]) assert.ok(pp.has(pid));
  assert.ok(!pp.has(301));
});

test('idle threshold, --days 0, and missing transcript', () => {
  assert.equal(run([S(301)], { last: { 301: NOW - 1 * DAY } })[0].ok, false);
  assert.match(run([S(301)], { last: { 301: NOW - 1 * DAY } })[0].reason, /active/);
  assert.equal(run([S(301)], { days: 0, last: { 301: NOW - 1000 } })[0].ok, true);
  assert.match(run([S(301)], { last: { 301: null } })[0].reason, /no transcript/);
});

test('busy: agent status, pane status, shell child, cpu', () => {
  assert.match(run([S(301, { status: 'busy' })])[0].reason, /agent status "busy"/);
  assert.match(run([S(301, { status: 'waiting' })])[0].reason, /busy/);
  const pane = { ...herdrPaneFromGet(fx('herdr-get-busy.json'), procs), foregroundPid: 301 };
  assert.match(run([S(301)], { panes: [pane] })[0].reason, /herdr status/);
  assert.match(run([S(501)])[0].reason, /shell child/);
  assert.match(run([S(401, { status: null })])[0].reason, /cpu 7.5/); // no idle status: one ps reading > 5% is busy
  assert.equal(run([S(401)])[0].ok, true); // status idle: 7.5% is under the sustained bar
  const ok = run([S(301)])[0];
  assert.equal(ok.ok, true);
  assert.equal(ok.memMb, Math.round(60000 / 1024)); // claude + its node child
});

test('no tty -> skip', () => {
  assert.match(run([S(301, { tty: null })])[0].reason, /no terminal/);
});

test('--only filters by pid, pane id or session prefix', () => {
  const panes = parseTmuxPanes(fx('tmux-panes.txt'));
  const all = [S(301), S(601)];
  assert.deepEqual(run(all, { only: '601', panes }).map((r) => r.session.pid), [601]);
  assert.deepEqual(run(all, { only: '%0', panes }).map((r) => r.session.pid), [301]);
  assert.deepEqual(run(all, { only: 'sess-601', panes }).map((r) => r.session.pid), [601]);
  assert.deepEqual(run(all, { only: '12345', panes }), []);
  assert.ok(!matchesOnly('sess', S(301), null)); // too-short prefixes never match
});

// ---------- parking ----------
test('hookShellFor / parkMethod', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'as-home-'));
  const env = { AGENT_SNOOZE_HOME: home };
  fs.mkdirSync(path.join(home, 'hooks'));
  const tmuxPane = parseTmuxPanes(fx('tmux-panes.txt'))[0];
  assert.equal(parkMethod(S(301), tmuxPane, procs, env), 'tmux');
  assert.equal(parkMethod(S(301), null, procs, env), 'tty');
  fs.writeFileSync(path.join(home, 'hooks', 'ttys002'), '300\n'); // a 0.1 snippet: it looks for tty-keyed records
  assert.equal(hookShellFor(S(301), procs, env), null);
  assert.equal(parkMethod(S(301), tmuxPane, procs, env), 'tmux');
  fs.writeFileSync(path.join(home, 'hooks', 'ttys002'), '300 v2\n'); // the shell that launched claude 301
  assert.equal(hookShellFor(S(301), procs, env), 300);
  assert.equal(parkMethod(S(301), tmuxPane, procs, env), 'hook');
  fs.writeFileSync(path.join(home, 'hooks', 'ttys002'), '200 v2\n'); // stale: other tty, not a parent
  assert.equal(hookShellFor(S(301), procs, env), null);
  fs.rmSync(home, { recursive: true });
});

test('closeProcess: SIGTERM then wait; reports slow and stuck exits', () => {
  let left = 3, sent = null;
  const ok = closeProcess(42, { timeoutMs: 5000, kill: (p, s) => { sent = [p, s]; }, isAlive: () => left-- > 0 });
  assert.deepEqual(sent, [42, 'SIGTERM']);
  assert.equal(ok.ok, true);
  const stuck = closeProcess(42, { timeoutMs: 300, kill: () => {}, isAlive: () => true });
  assert.equal(stuck.ok, false);
  const gone = closeProcess(42, { kill: () => { const e = new Error('x'); e.code = 'ESRCH'; throw e; } });
  assert.equal(gone.ok, true);
});

// ---------- cli + hook ----------
test('parseArgs', () => {
  assert.deepEqual(parseArgs([]), { cmd: 'snooze', apply: false, days: 3, only: null, tty: null, now: false, emit: false, lazy: false, wakeShell: 'posix', shell: null, session: null, dismiss: false, json: false, force: false, arg: null });
  const o = parseArgs(['--apply', '--days', '0', '--only', '%3']);
  assert.equal(o.apply, true); assert.equal(o.days, 0); assert.equal(o.only, '%3');
  assert.equal(parseArgs(['init', 'fish']).shell, 'fish');
  assert.equal(parseArgs(['wake', '--now']).cmd, 'wake');
  assert.throws(() => parseArgs(['--days', '-1']));
  assert.throws(() => parseArgs(['--bogus']));
});

test('init snippets exist for zsh, bash, fish and run wake on a parked tty', () => {
  for (const sh of ['zsh', 'bash', 'fish']) {
    const s = initSnippet(sh, { cmd: 'agent-snooze' });
    assert.match(s, /parked/);
    assert.match(s, /agent-snooze wake --emit --lazy/);
    assert.match(s, /_agent_snooze_ask/);
    assert.match(s, /hooks/);
  }
  assert.equal(initSnippet('tcsh'), null);
});

test('resumeLine quotes cwd and argv for the shell', async () => {
  const { resumeLine } = await import('../src/wake.js');
  const line = resumeLine({ resume: { cwd: "/tmp/it's here", argv: ['claude', '--resume', 'abc-123'] } });
  assert.equal(line, `cd '/tmp/it'\\''s here' && 'claude' '--resume' 'abc-123'`);
});

// ---------- GUI terminals (AppleScript) ----------
import { parseOsaPanes, atShellFromPs, isDenied, ttyAtShell } from '../src/terminals/applescript.js';
import iterm2 from '../src/terminals/iterm2.js';
import terminalApp from '../src/terminals/terminal-app.js';
import { TERMINALS } from '../src/terminals/index.js';

test('osascript listing: tty normalised, rows without a tty dropped, busy and title kept', () => {
  const panes = parseOsaPanes(fx('osa-panes.txt'), 'terminal-app');
  assert.equal(panes.length, 2);
  assert.deepEqual(panes[0], { connector: 'terminal-app', id: '/dev/ttys004', tty: '/dev/ttys004', winId: '101', shellPid: null, current: null, label: 'my tab', busy: null });
  assert.equal(panes[1].label, '/dev/ttys007');
  assert.match(panes[1].busy, /running/);
});

test('GUI connectors are registered and map a session by tty', () => {
  assert.ok(TERMINALS.includes(iterm2) && TERMINALS.includes(terminalApp));
  const panes = parseOsaPanes(fx('osa-panes.txt'), 'iterm2');
  assert.equal(findPane({ pid: 1, tty: '/dev/ttys007' }, panes).tty, '/dev/ttys007');
});

test('atShell: only when every foreground process is a shell', () => {
  assert.equal(atShellFromPs(fx('ps-tty-shell.txt')), true);
  assert.equal(atShellFromPs(fx('ps-tty-claude.txt')), false);
  assert.equal(atShellFromPs(''), false);
  assert.equal(ttyAtShell('ttys004', { run: () => ({ ok: true, stdout: fx('ps-tty-shell.txt') }) }), true);
});

test('typeLine: text goes as argv; denial and missing tab give clean errors; listPanes returns []', () => {
  const env = { ...process.env, AGENT_SNOOZE_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'as-')) };
  const pane = { tty: '/dev/ttys004' };
  let seen;
  const ok = (cmd, args) => { seen = [cmd, args]; return { ok: true, stdout: 'ok\n', stderr: '' }; };
  assert.deepEqual(terminalApp.typeLine(pane, 'echo "hi"', { run: ok, env }), { ok: true });
  assert.equal(seen[0], 'osascript');
  assert.deepEqual(seen[1].slice(-2), ['/dev/ttys004', 'echo "hi"']);
  assert.match(seen[1][1], /do script txt in t/);
  assert.match(iterm2.typeLine(pane, 'x', { run: ok, env }).ok ? seen[1][1] : '', /write text txt/);
  const denied = () => ({ ok: false, stdout: '', stderr: 'execution error: Not authorized to send Apple events to Terminal. (-1743)' });
  assert.match(terminalApp.typeLine(pane, 'x', { run: denied, env }).error, /Automation permission denied/);
  assert.deepEqual(terminalApp.listPanes({ run: denied, env }), []);
  assert.match(fs.readFileSync(path.join(env.AGENT_SNOOZE_HOME, 'agent-snooze.log'), 'utf8'), /Automation permission denied for Terminal/);
  const nf = () => ({ ok: true, stdout: 'notfound\n', stderr: '' });
  assert.match(iterm2.typeLine(pane, 'x', { run: nf, env }).error, /no iTerm2 tab/);
  assert.equal(isDenied('(-1743)'), true);
  assert.equal(isDenied('syntax error'), false);
});

test('available(): false when the app is not running, never launches', () => {
  const calls = [];
  const none = (cmd, args) => { calls.push([cmd, ...args]); return { ok: false, stdout: '', stderr: '' }; };
  const env = { ...process.env, AGENT_SNOOZE_FORCE_OSA: '1' };
  assert.equal(terminalApp.available({ run: none, env }), false);
  assert.equal(iterm2.available({ run: none, env }), false);
  assert.deepEqual(calls, [['pgrep', '-x', 'Terminal'], ['pgrep', '-x', 'iTerm2']]);
});

// ---------- Kitty, WezTerm, cmux ----------
import kitty, { parseKittyLs, kittySockets } from '../src/terminals/kitty.js';
import wezterm, { parseWeztermList } from '../src/terminals/wezterm.js';
import cmux, { treeInfo, buildPanes, scanSurfaces, verifyPane, cmuxEnvOf } from '../src/terminals/cmux.js';

test('kitty: ls parsed, tty from shell pid via ps, foreground = non-shell process', () => {
  const procs = new Map([[300, { tty: '/dev/ttys010' }], [310, { tty: '/dev/ttys011' }]]);
  const panes = parseKittyLs(fx('kitty-ls.json'), 'unix:/tmp/kitty-x', procs);
  assert.equal(panes.length, 2);
  assert.deepEqual(panes[1], { connector: 'kitty', id: '2', sock: 'unix:/tmp/kitty-x', tty: '/dev/ttys011', shellPid: 310, foregroundPid: 311, current: 'claude', label: 'claude', busy: null });
  assert.equal(findPane({ pid: 311, tty: null }, panes).id, '2');
  assert.equal(findPane({ pid: 9, tty: '/dev/ttys010' }, panes).id, '1');
});

test('kitty: socket candidates and typeLine args', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-'));
  assert.deepEqual(kittySockets({ KITTY_LISTEN_ON: 'unix:/a/b', AGENT_SNOOZE_KITTY_SOCKET: 'unix:/c' }, dir), ['unix:/c', 'unix:/a/b']);
  let seen;
  const run = (cmd, args) => { seen = [cmd, args]; return { ok: true, stdout: '', stderr: '' }; };
  const env = { ...process.env, AGENT_SNOOZE_KITTY: '/bin/kitten' };
  assert.deepEqual(kitty.typeLine({ id: '2', sock: 'unix:/s' }, 'echo hi', { run, env }), { ok: true });
  assert.deepEqual(seen[1], ['@', '--to', 'unix:/s', 'send-text', '--match', 'id:2', '--', 'echo hi\r']);
  const bad = () => ({ ok: false, stdout: '', stderr: 'boom\n' });
  assert.equal(kitty.typeLine({ id: '2', sock: 'unix:/s' }, 'x', { run: bad, env }).error, 'boom');
});

test('kitty: remote control off means unavailable (no sockets answer)', () => {
  const env = { PATH: '', AGENT_SNOOZE_KITTY: '/bin/kitten', AGENT_SNOOZE_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'as-')) };
  const run = (cmd, args) => (cmd === 'pgrep' ? { ok: true, stdout: '1\n', stderr: '' } : { ok: false, stdout: '', stderr: 'no socket' });
  assert.equal(kitty.available({ run, env }), false);
  assert.match(fs.readFileSync(path.join(env.AGENT_SNOOZE_HOME, 'agent-snooze.log'), 'utf8'), /allow_remote_control yes/);
});

test('wezterm: tty_name maps panes, pane without tty stays unmapped, typeLine pins the socket', () => {
  const panes = parseWeztermList(fx('wezterm-list.json'), '/s/gui-sock-1');
  assert.equal(panes.length, 3);
  assert.equal(panes[1].tty, '/dev/ttys058');
  assert.equal(panes[2].tty, null);
  assert.equal(findPane({ pid: 1, tty: '/dev/ttys058' }, panes).id, '3');
  let seen;
  const run = (cmd, args, o) => { seen = [cmd, args, o.env.WEZTERM_UNIX_SOCKET]; return { ok: true, stdout: '', stderr: '' }; };
  const env = { ...process.env, AGENT_SNOOZE_WEZTERM: '/bin/wezterm' };
  assert.deepEqual(wezterm.typeLine({ id: '3', sock: '/s/gui-sock-1' }, 'echo hi', { run, env }), { ok: true });
  assert.deepEqual(seen[1], ['cli', 'send-text', '--pane-id', '3', '--no-paste', 'echo hi\r']);
  assert.equal(seen[2], '/s/gui-sock-1');
});

// A fake macOS process table where every process carries the CMUX_SURFACE_ID of the tab it runs in.
// procs: [{ pid, tty, stat, comm, args?, surf, ws? }]. Answers ps axeww / ps eww -p / ps -t; cmux calls are recorded.
const SA = 'AAAAAAAA-0000-4000-8000-000000000001';   // test tab
const SB = 'BBBBBBBB-0000-4000-8000-000000000002';   // the user's real tab
const OLD_CMUX_HELP = { agent: "Unknown command 'agent'. Run 'cmux help' to see available commands.", hib: 'Usage: cmux agent-hibernation <on|off> [--json]\n\nEnable or disable Agent Hibernation.' };
const NEW_CMUX_HELP = { agent: 'Usage: cmux agent hibernate <surface> [--workspace <id|ref|index>] [--json]', hib: 'Usage: cmux agent-hibernation <on|off> [--json]\n       cmux agent-hibernation <hibernate|wake> <surface> [--workspace <id|ref|index>] [--json]' };
// hib: null = old cmux (0.64.13, no per-tab hibernate); NEW_CMUX_HELP = cmux with `agent hibernate`.
// onHib(args) answers `agent hibernate|wake ...` calls; --help calls are read-only and kept apart in helpCalls.
function cmuxWorld(procs, { tree = null, failCmux = false, hib = null, onHib = null } = {}) {
  const cmuxCalls = [], helpCalls = [];
  const line = (p) => `${p.pid} ${p.ppid || 1} ${p.tty} ${p.args || p.comm} ${p.surf ? `CMUX_SURFACE_ID=${p.surf} CMUX_WORKSPACE_ID=${p.ws || 'CCCCCCCC-0000-4000-8000-000000000003'}` : ''} HOME=/h`;
  const run = (cmd, args) => {
    const ok = (stdout) => ({ ok: true, stdout, stderr: '' });
    if (cmd === 'ps') {
      if (args[0] === 'axeww') return ok(procs.map(line).join('\n') + '\n');
      if (args[0] === 'eww') { const p = procs.find((x) => String(x.pid) === args.at(-1)); return p ? ok(line(p).replace(/^\S+ \S+ \S+ /, '') + '\n') : { ok: false, stdout: '', stderr: '' }; }
      const ti = args.indexOf('-t');
      const rows = procs.filter((p) => ti >= 0 && p.tty === args[ti + 1]);
      const fmt = args[args.indexOf('-o') + 1];
      const f = { 'pid=,stat=,comm=': (p) => `${p.pid} ${p.stat} ${p.comm}`, 'pid=,args=': (p) => `${p.pid} ${p.args || p.comm}`,
        'stat=,comm=': (p) => `${p.stat} ${p.comm}`, 'pid=,comm=': (p) => `${p.pid} ${p.comm}` }[fmt];
      return ok(rows.map(f).join('\n') + '\n');
    }
    if (cmd === 'pgrep') return { ok: false, stdout: '', stderr: '' };
    if (args.includes('--help')) {
      helpCalls.push(args);
      const h = hib || OLD_CMUX_HELP;
      return args[0] === 'agent' ? (hib ? ok(h.agent) : { ok: false, stdout: '', stderr: h.agent }) : ok(h.hib);
    }
    cmuxCalls.push(args);
    if ((args[0] === 'agent' || args[0] === 'agent-hibernation') && onHib) return onHib(args);
    if (args[0] === 'tree') return tree ? ok(JSON.stringify(tree)) : { ok: false, stdout: '', stderr: 'x' };
    return failCmux ? { ok: false, stdout: '', stderr: 'Broken pipe' } : ok('');
  };
  return { run, cmuxCalls, helpCalls, procs };
}

test('cmux: env parse, live surface scan, tree info only by the surface\'s own UUID', () => {
  assert.deepEqual(cmuxEnvOf(`zsh CMUX_SURFACE_ID=${SA.toLowerCase()} CMUX_WORKSPACE_ID=nope`), { surface: SA, workspace: null });
  assert.deepEqual(cmuxEnvOf('zsh HOME=/h'), { surface: null, workspace: null });
  const w = cmuxWorld([{ pid: 10, tty: 'ttys050', stat: 'Ss', comm: '-zsh', surf: SA }, { pid: 11, tty: 'ttys050', stat: 'S+', comm: 'claude', surf: SA },
    { pid: 20, tty: '??', stat: 'S', comm: 'node', surf: SB }]);
  const m = scanSurfaces({ run: w.run });
  assert.deepEqual([...m.keys()], [SA], 'no-tty processes ignored');
  assert.deepEqual([...m.get(SA).ttys], ['/dev/ttys050']);
  const info = treeInfo({ workspaces: [{ id: 'CCCCCCCC-0000-4000-8000-000000000003', title: 'WS title', selected_surface_id: SB, panes: [{ surfaces: [
    { ref: 'surface:18', id: SA.toLowerCase(), title: 'SNZ-RP', tty: '/dev/ttys041', type: 'terminal' },
    { ref: 'surface:11', title: 'no uuid', tty: '/dev/ttys050', type: 'terminal' }] }] }] });
  assert.deepEqual([...info.keys()], [SA], 'workspace node and uuid-less surface never keyed; selected_surface_id ignored');
  assert.equal(info.get(SA).ref, 'surface:18'); assert.equal(info.get(SA).title, 'SNZ-RP');
  assert.deepEqual(treeInfo('not json').size, 0);
});

test('cmux: unavailable outside cmux (cmuxOnly socket) with a log hint; typeLine verifies, then sends text + Enter to the surface UUID', () => {
  const env = { PATH: '', AGENT_SNOOZE_CMUX: '/bin/cmux', AGENT_SNOOZE_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'as-')) };
  const run = (cmd) => ({ ok: cmd === 'pgrep', stdout: '1\n', stderr: '' });
  assert.equal(cmux.available({ run, env: { ...env, AGENT_SNOOZE_DISABLE_CMUX: '1', CMUX_SURFACE_ID: 'x' } }), false, 'opt-out');
  assert.equal(cmux.available({ run, env }), false);
  assert.match(fs.readFileSync(path.join(env.AGENT_SNOOZE_HOME, 'agent-snooze.log'), 'utf8'), /run from a cmux tab/);
  assert.equal(cmux.available({ run, env: { ...env, CMUX_SURFACE_ID: 'x', AGENT_SNOOZE_EXPERIMENTAL_CMUX: '1' } }), true);
  const w = cmuxWorld([{ pid: 10, tty: 'ttys050', stat: 'Ss+', comm: '-zsh', surf: SA }]);
  const pane = { connector: 'cmux', id: SA, tty: '/dev/ttys050', workspace: 'CCCCCCCC-0000-4000-8000-000000000003' };
  assert.deepEqual(cmux.typeLine(pane, 'echo hi', { run: w.run, env }), { ok: true });
  assert.deepEqual(w.cmuxCalls, [['send', '--surface', SA, '--workspace', pane.workspace, '--', 'echo hi'], ['send-key', '--surface', SA, '--workspace', pane.workspace, 'enter']]);
  w.cmuxCalls.length = 0;
  const r = cmux.typeLine({ connector: 'cmux', id: 'surface:2', tty: '/dev/ttys050' }, 'x', { run: w.run, env });
  assert.equal(r.ok, false); assert.match(r.error, /ABORT-PARK: cannot verify cmux tab/); assert.equal(w.cmuxCalls.length, 0, 'a short ref is never trusted');
  assert.ok(TERMINALS.includes(kitty) && TERMINALS.includes(wezterm) && TERMINALS.includes(cmux));
});

test('cmux SAFETY: the 0.3.0 incident. A stale saved file + stale tree tty can never put a session on another tab', () => {
  // Live truth: test tab A on ttys050 (shell + the test claude 73305). User tab B ("App Idea") on ttys041 runs claude 68950.
  // Stale: cmux's saved file says "App Idea" is on ttys050; the tree also reports ttys050 for B (restored tab).
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'snz-stale-'));
  const sessionFile = path.join(home, 'session.json');
  fs.writeFileSync(sessionFile, JSON.stringify({ windows: [{ tabManager: { workspaces: [{ panels: [
    { id: SB, ttyName: 'ttys050', customTitle: 'App Idea', directory: '/Users/bo/orion' },
    { id: SA, ttyName: 'ttys099', customTitle: 'SNZ-RP', directory: '/t' },
  ] }] } }] }));
  const env = { AGENT_SNOOZE_HOME: home, AGENT_SNOOZE_CMUX: '/fake/cmux', AGENT_SNOOZE_CMUX_SESSION_FILE: sessionFile, PATH: '' };
  const tree = { windows: [{ workspaces: [{ panes: [{ surfaces: [
    { ref: 'surface:11', id: SB, title: 'App Idea', tty: '/dev/ttys050', type: 'terminal' },
    { ref: 'surface:18', id: SA, title: 'SNZ-RP', tty: '/dev/ttys050', type: 'terminal' }] }] }] }] };
  // macOS hides the env of tab shells (children of the setuid login); only their children show CMUX_SURFACE_ID.
  const procs = [
    { pid: 900, tty: 'ttys050', stat: 'Ss', comm: '-zsh' }, { pid: 73305, ppid: 900, tty: 'ttys050', stat: 'S+', comm: 'claude', surf: SA },
    { pid: 800, tty: 'ttys041', stat: 'Ss', comm: '-zsh' }, { pid: 68950, ppid: 800, tty: 'ttys041', stat: 'S+', comm: 'claude', surf: SB },
  ];
  const w = cmuxWorld(procs, { tree });
  const panes = cmux.listPanes({ run: w.run, env });
  const p50 = findPane({ pid: 73305, tty: '/dev/ttys050' }, panes);
  assert.equal(p50.id, SA, 'ttys050 belongs to the test tab by the processes\' own env');
  assert.equal(p50.tabName, 'SNZ-RP', 'name looked up by surface id, never by tty');
  assert.equal(panes.find((p) => p.id === SB).tty, '/dev/ttys041');
  assert.equal(p50.shellPid, 900, 'the tab shell is the ancestor of the process that carries the id');
  // full snooze: every cmux call targets A only, the record names A / SNZ-RP
  let killed = false;
  const logs = [], ttyWrites = [];
  const c = { session: { agent: 'claude', pid: 73305, sessionId: '9f09bdf4-e583-40b8-a6be-0e7bda11233b', tty: '/dev/ttys050', cwd: '/t' }, pane: p50,
    adapter: { resumeCommand: (s) => ({ argv: ['claude', '--resume', s.sessionId], cwd: '/t' }), recheck: () => null }, idle: 0, memMb: 1 };
  const res = snoozeOne(c, { procs: new Map(), env, log: (l) => logs.push(l), run: w.run, isAlive: () => !killed,
    close: () => { killed = true; procs.splice(procs.findIndex((p) => p.pid === 73305), 1); procs[0].stat = 'Ss+'; return { ok: true, ms: 0 }; },
    sleep: () => {}, waitMs: 0, stableMs: 0, writeTty: (d, t) => { ttyWrites.push(d); return true; } });
  assert.equal(res.ok, true, logs.join('\n')); assert.equal(res.method, 'cmux');
  assert.ok(w.cmuxCalls.filter((a) => a[0] !== 'tree').length >= 3);
  for (const a of w.cmuxCalls.filter((x) => x[0] !== 'tree')) {
    assert.equal(a[a.indexOf('--surface') + 1], SA, `cmux ${a[0]} targets the test tab`);
    assert.ok(!a.join(' ').includes(SB) && !a.includes('surface:11'));
  }
  const line = w.cmuxCalls.find((a) => a[0] === 'send').at(-1);
  assert.match(line, /💤 SNZ-RP/); assert.ok(!line.includes('App Idea'));
  assert.equal(findParked('9f09bdf4', env).tabName, 'SNZ-RP');
  fs.rmSync(home, { recursive: true });
});

test('cmux SAFETY: pane that does not match the session\'s own surface -> ABORT-PARK, nothing done to any tab, tty message', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'snz-mis-'));
  const env = { AGENT_SNOOZE_HOME: home, AGENT_SNOOZE_CMUX: '/fake/cmux', AGENT_SNOOZE_CMUX_SESSION_FILE: path.join(home, 'none'), PATH: '' };
  // The session (pid 73305) runs on ttys050 in surface A, at a shell after the kill. A wrong mapping hands us pane B,
  // whose real tab runs a live claude. Nothing may be cleared or typed anywhere.
  const procs = [
    { pid: 900, tty: 'ttys050', stat: 'Ss', comm: '-zsh' }, { pid: 73305, ppid: 900, tty: 'ttys050', stat: 'S+', comm: 'claude', surf: SA },
    { pid: 800, tty: 'ttys041', stat: 'Ss', comm: '-zsh' }, { pid: 68950, ppid: 800, tty: 'ttys041', stat: 'S+', comm: 'claude', surf: SB },
  ];
  for (const wrong of [{ connector: 'cmux', id: SB, tty: '/dev/ttys050', label: 'App Idea', tabName: 'App Idea' },   // stale tty
    { connector: 'cmux', id: SB, tty: '/dev/ttys041', label: 'App Idea', tabName: 'App Idea' },                          // right tty for B, wrong session
    { connector: 'cmux', id: 'surface:11', tty: '/dev/ttys050', label: 'App Idea' }]) {                                  // a ref, not a live id
    const w = cmuxWorld(procs.map((p) => ({ ...p })));
    let killed = false;
    const logs = [], ttyWrites = [];
    const c = { session: { agent: 'claude', pid: 73305, sessionId: '9f09bdf4-e583-40b8-a6be-0e7bda11233b', tty: '/dev/ttys050', cwd: '/t' }, pane: wrong,
      adapter: { resumeCommand: (s) => ({ argv: ['claude', '--resume', s.sessionId], cwd: '/t' }), recheck: () => null }, idle: 0, memMb: 1 };
    const res = snoozeOne(c, { procs: new Map(), env, log: (l) => logs.push(l), run: w.run, isAlive: () => !killed,
      close: () => { killed = true; return { ok: true, ms: 0 }; }, sleep: () => {}, waitMs: 0, stableMs: 0, writeTty: (d) => { ttyWrites.push(d); return true; } });
    assert.deepEqual(w.cmuxCalls, [], `no cmux call at all (${wrong.id} ${wrong.tty})`);
    assert.ok(logs.some((l) => /^ABORT-PARK: cannot verify cmux tab/.test(l)), logs.join('\n'));
    assert.equal(res.method, 'tty'); assert.deepEqual(ttyWrites, ['/dev/ttys050'], 'tty message on the session\'s own tty');
    const rec = findParked('9f09bdf4', env);
    assert.equal(rec.pane, null); assert.equal(rec.tabName, null); assert.ok(!JSON.stringify(rec).includes('App Idea'));
    removeParked(rec, env);
  }
  fs.rmSync(home, { recursive: true });
});

test('cmux SAFETY: session tty is a plain shell but the surface we would type into runs claude -> nothing typed', () => {
  const env = { AGENT_SNOOZE_CMUX: '/fake/cmux', PATH: '' };
  // ttys050 (the session's tty) is a plain shell. Surface B is the target; B's claude carries B's id.
  const procs = [
    { pid: 900, tty: 'ttys050', stat: 'Ss+', comm: '-zsh' }, { pid: 901, ppid: 900, tty: 'ttys050', stat: 'S', comm: 'sleep', surf: SA },
    { pid: 800, tty: 'ttys041', stat: 'Ss', comm: '-zsh' }, { pid: 68950, ppid: 800, tty: 'ttys041', stat: 'S+', comm: 'claude', surf: SB },
  ];
  const w = cmuxWorld(procs);
  for (const pane of [{ connector: 'cmux', id: SB, tty: '/dev/ttys050', shellPid: 900 }, { connector: 'cmux', id: SB, tty: '/dev/ttys041', shellPid: 800 }]) {
    const t = cmux.typeLine(pane, 'wait line', { run: w.run, env });
    assert.equal(t.ok, false); assert.match(t.error, /ABORT-PARK: cannot verify cmux tab/);
  }
  assert.deepEqual(w.cmuxCalls, [], 'nothing sent to any surface');
  assert.match(verifyPane({ connector: 'cmux', id: SB, tty: '/dev/ttys041' }, { run: w.run, forTyping: true }).why, /claude pid 68950 runs in surface/);
  // the park gate also looks at the tab we type into, not the session's tty
  const g = typeGate({ check: paneCheck(cmux, { connector: 'cmux', id: SB, tty: '/dev/ttys041' }, '/dev/ttys041', { run: w.run, env }), waitMs: 0, stableMs: 0, sleep: () => {} });
  assert.equal(g.state, 'agent');
});

test('cmux SAFETY: a plain shell with nothing that shows its surface id is never a pane; the shell fallback needs the proven shell pid on the same tty', () => {
  const w = cmuxWorld([{ pid: 900, tty: 'ttys050', stat: 'Ss+', comm: '-zsh' }]);
  assert.deepEqual(buildPanes(scanSurfaces({ run: w.run })), [], 'restored plain shell: unprovable, so no pane (repark skips it)');
  assert.equal(verifyPane({ connector: 'cmux', id: SA, tty: '/dev/ttys050', shellPid: 900 }, { run: w.run, forTyping: true }).ok, true, 'shell proven while the agent ran');
  assert.equal(verifyPane({ connector: 'cmux', id: SA, tty: '/dev/ttys050', shellPid: 901 }, { run: w.run, forTyping: true }).ok, false, 'other/dead shell pid');
  assert.equal(verifyPane({ connector: 'cmux', id: SA, tty: '/dev/ttys051', shellPid: 900 }, { run: w.run, forTyping: true }).ok, false, 'shell on another tty');
  assert.equal(verifyPane({ connector: 'cmux', id: SA, tty: '/dev/ttys050', shellPid: 900 }, { run: w.run }).ok, false, 'not enough to clear a binding');
  assert.equal(verifyPane({ connector: 'cmux', id: SA, tty: '/dev/ttys050' }, { run: w.run, forTyping: true }).ok, false, 'no shell pid, no proof');
});

test('cmux SAFETY: a surface id seen on two ttys (tmux/herdr started from a cmux tab) or two surfaces on one tty is never a pane', () => {
  const m = scanSurfaces({ run: cmuxWorld([
    { pid: 1, tty: 'ttys001', stat: 'Ss', comm: '-zsh', surf: SA }, { pid: 2, tty: 'ttys002', stat: 'Ss', comm: '-zsh', surf: SA },
    { pid: 3, tty: 'ttys003', stat: 'Ss', comm: '-zsh', surf: SB }, { pid: 4, tty: 'ttys003', stat: 'Ss', comm: 'zsh', surf: 'DDDDDDDD-0000-4000-8000-000000000004' },
  ]).run });
  assert.deepEqual(buildPanes(m), []);
});

// ---------- codex adapter ----------
import codex, { findCodexProcs, parseLsofRollouts, readMeta, turnState, threadName, isCodexBinary } from '../src/agents/codex.js';
import { AGENTS } from '../src/agents/index.js';

const CX_ID = '0a0b0c0d-1111-7222-8333-444455556666';

test('codex: process detection (node wrapper -> pid is the wrapper; native binary; nested and tty-less skipped)', () => {
  const p = parsePs(fx('ps-codex.txt'));
  assert.ok(isCodexBinary(p.get(702)) && isCodexBinary(p.get(801)) && !isCodexBinary(p.get(701)));
  assert.deepEqual(findCodexProcs(p), [
    { pid: 701, binPid: 702, tty: '/dev/ttys010' },
    { pid: 801, binPid: 801, tty: '/dev/ttys011' },
  ]);
});

test('codex: lsof -F pn maps pid -> live .jsonl rollout only (no .zst, no locks)', () => {
  const m = parseLsofRollouts(fx('codex-lsof.txt'));
  assert.equal(m.get(702), `/HOME/.codex/sessions/2026/11/18/rollout-2026-11-18T14-04-18-${CX_ID}.jsonl`);
  assert.equal(m.has(801), false);
});

test('codex: session_meta, last activity from transcript, turn state', () => {
  const f = path.join(FIX, 'codex-rollout.jsonl');
  assert.deepEqual(readMeta(f), { id: CX_ID, cwd: '/tmp/proj', source: 'cli' });
  assert.deepEqual(codex.lastActivity({ rollout: f }), { ms: Date.parse('2026-11-12T09:00:06.000Z'), source: 'transcript' });
  assert.equal(turnState(fx('codex-rollout.jsonl')), 'done');
  assert.equal(turnState('{"type":"event_msg","payload":{"type":"task_started"}}\n'), 'running');
  assert.equal(turnState('{"type":"event_msg","payload":{"type":"task_started"}}\n{"type":"event_msg","payload":{"type":"turn_aborted"}}\n'), 'done');
  assert.equal(turnState(''), null);
  assert.equal(codex.busyReason({ rollout: f }), null);
  assert.deepEqual(codex.resumeCommand({ sessionId: CX_ID, cwd: '/tmp/proj' }), { argv: ['codex', 'resume', CX_ID], cwd: '/tmp/proj' });
});

test('codex: listSessions + recheck with a fake CODEX_HOME and lsof', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'as-codex-'));
  const dir = path.join(home, 'sessions/2026/11/18');
  fs.mkdirSync(dir, { recursive: true });
  const roll = path.join(dir, `rollout-2026-11-18T14-04-18-${CX_ID}.jsonl`);
  fs.copyFileSync(path.join(FIX, 'codex-rollout.jsonl'), roll);
  fs.writeFileSync(path.join(home, 'session_index.jsonl'), `{"id":"${CX_ID}","thread_name":"Old name"}\n{"id":"${CX_ID}","thread_name":"Say hi"}\n`);
  const lsof = fx('codex-lsof.txt').replaceAll('/HOME/.codex', home);
  const calls = [];
  const run = (cmd, args) => { calls.push([cmd, ...args]); return { ok: true, stdout: lsof }; };
  const p = parsePs(fx('ps-codex.txt'));
  const [s, ...rest] = codex.listSessions({ procs: p, env: { CODEX_HOME: home }, run });
  assert.equal(rest.length, 0); // 801 has no live rollout (only a .zst)
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 5), ['lsof', '-nP', '-a', '-p', '702,801']);
  assert.equal(s.agent, 'codex'); assert.equal(s.pid, 701); assert.deepEqual(s.pids, [701, 702]);
  assert.equal(s.sessionId, CX_ID); assert.equal(s.cwd, '/tmp/proj'); assert.equal(s.name, 'Say hi');
  assert.equal(threadName(home, 'nope'), null);
  assert.equal(codex.recheck(s, run), null);
  assert.equal(codex.recheck(s, () => ({ ok: false, stdout: '' })), 'rollout no longer open');
  // a new turn starts after the dry run -> busy on recheck
  fs.appendFileSync(roll, '\n{"timestamp":"2026-11-18T10:00:00Z","type":"event_msg","payload":{"type":"task_started"}}\n');
  assert.equal(codex.busyReason(s), 'turn in progress');
  assert.equal(codex.recheck(s, run), 'turn in progress');
  // `codex exec` sessions are skipped
  fs.writeFileSync(roll, fs.readFileSync(roll, 'utf8').replace('"source":"cli"', '"source":"exec"'));
  assert.equal(codex.listSessions({ procs: p, env: { CODEX_HOME: home }, run }).length, 0);
  fs.rmSync(home, { recursive: true, force: true });
});

test('codex: registered; --only matches the native binary pid too; evaluate skips a busy turn', () => {
  assert.deepEqual(AGENTS.map((a) => a.name), ['claude', 'codex']);
  const s = { agent: 'codex', pid: 701, pids: [701, 702], sessionId: CX_ID, tty: '/dev/ttys010' };
  assert.ok(matchesOnly('702', s, null) && matchesOnly('701', s, null) && !matchesOnly('703', s, null));
  const p = parsePs(fx('ps-codex.txt'));
  const fake = (busy) => ({ lastActivity: () => ({ ms: NOW - 5 * DAY }), busyReason: () => busy });
  const ev = (busy) => evaluate({ sessions: [s], panes: [], procs: p, adapters: { codex: fake(busy) }, protect: new Set([1]), days: 3, now: NOW })[0];
  assert.equal(ev(null).ok, true);
  assert.equal(ev(null).memMb, Math.round((27000 + 110000 + 40000) / 1024));
  assert.equal(ev('turn in progress').reason, 'busy (turn in progress)');
});

// ---------- shell-only wake prompt (no Node while waiting) ----------
import { spawnSync } from 'node:child_process';
import { wakeTypedLine, sleepText, sleepTitle, plainTitle, fishQ, shellKind, q as shq } from '../src/park.js';

const ODD = [`it's "quoted" $HOME \`tick\` \\ back`, 'emoji 🧴 \u00e9', 'line1\nline2\x1b[31m', '$(touch /tmp/agent-snooze-pwned)'];
const recFor = (label) => ({ label, agent: 'claude', idleDays: 4 });

test('wake line (posix): waits with printf + read, starts Node only after Enter', () => {
  const line = wakeTypedLine(recFor('x'), 'posix', 'NODE SCRIPT');
  assert.match(line, /^printf '.*%s\\n' '.*'; read -r _; printf '.*'; eval "\$\(NODE SCRIPT wake --emit --now\)"$/);
  assert.ok(line.indexOf('read -r _') < line.indexOf('NODE SCRIPT'), 'no node before read');
});

test('wake line (fish): fish read + command substitution, --shell fish', () => {
  const line = wakeTypedLine(recFor('x'), 'fish', 'NODE SCRIPT');
  assert.match(line, /; read -l _snooze; printf '[^']*' '[^']*' '[^']*'; eval \(NODE SCRIPT wake --emit --now --shell fish\)$/);
  assert.equal(fishQ(`a'b\\c`), `'a\\'b\\\\c'`);
});

test('wake line: odd labels survive real zsh and bash and never execute', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snz-'));
  const fake = path.join(dir, 'fake.sh');
  fs.writeFileSync(fake, '#!/bin/sh\necho "echo RESUMED"\n', { mode: 0o755 });
  for (const sh of ['zsh', 'bash']) {
    for (const label of ODD) {
      const line = wakeTypedLine(recFor(label), 'posix', shq(fake));
      const r = spawnSync(sh, ['-c', line], { input: '\n', encoding: 'utf8' });
      assert.equal(r.status, 0, `${sh} ${label}: ${r.stderr}`);
      assert.match(r.stdout, /RESUMED/);
      assert.ok(r.stdout.includes(sleepText(recFor(label))), `${sh}: text shown verbatim for ${JSON.stringify(label)}`);
    }
  }
  assert.ok(!fs.existsSync('/tmp/agent-snooze-pwned'));
  fs.rmSync(dir, { recursive: true });
});

test('wake line sets the tab title (OSC 0 + 2) before the message, and restores it after Enter; real zsh/bash', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snz-'));
  const fake = path.join(dir, 'fake.sh');
  fs.writeFileSync(fake, '#!/bin/sh\necho "echo RESUMED"\n', { mode: 0o755 });
  for (const sh of ['zsh', 'bash']) {
    for (const label of [...ODD, 'plain']) {
      const rec = recFor(label);
      const r = spawnSync(sh, ['-c', wakeTypedLine(rec, 'posix', shq(fake))], { input: '\n', encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      const t = sleepTitle(rec), p = plainTitle(rec);
      assert.ok(t.startsWith('💤 ') && !/[\u0000-\u001f\u007f]/.test(t), 'title has no control chars');
      const sleepOsc = `\x1b]0;${t}\x07\x1b]2;${t}\x07`;
      const plainOsc = `\x1b]0;${p}\x07\x1b]2;${p}\x07`;
      const i = r.stdout.indexOf(sleepOsc);
      assert.ok(i >= 0, `${sh}: sleep title set for ${JSON.stringify(label)}`);
      assert.ok(i < r.stdout.indexOf(sleepText(rec)), 'title before message');
      assert.ok(r.stdout.indexOf(plainOsc) > i, `${sh}: plain title restored`);
    }
  }
  assert.match(wakeTypedLine(recFor('x'), 'fish', 'C'), /printf '[^']*033\]0;%s[^']*' '💤 x \(claude\)'/);
  assert.ok(!fs.existsSync('/tmp/agent-snooze-pwned'));
  fs.rmSync(dir, { recursive: true });
});

test('wake line: fish form when fish is installed', { skip: spawnSync('fish', ['-c', 'true']).error ? 'fish not installed' : false }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snz-'));
  const fake = path.join(dir, 'fake.sh');
  fs.writeFileSync(fake, '#!/bin/sh\necho "echo RESUMED"\n', { mode: 0o755 });
  for (const label of ODD) {
    const r = spawnSync('fish', ['-c', wakeTypedLine(recFor(label), 'fish', fishQ(fake))], { input: '\n', encoding: 'utf8' });
    assert.equal(r.status, 0, `${label}: ${r.stderr}`);
    assert.match(r.stdout, /RESUMED/);
    assert.ok(r.stdout.includes(sleepText(recFor(label))));
  }
  fs.rmSync(dir, { recursive: true });
});

test('sleepText is one line; shellKind picks the tab shell, fish vs posix, bash fallback', () => {
  assert.ok(!/[\n\r\x1b]/.test(sleepText(recFor(ODD[2]))));
  const procs = parsePs([' 10 1 0 100 ttys001 -fish', ' 11 10 0 100 ttys001 claude', ' 20 1 0 100 ttys002 -zsh', ' 21 20 0 100 ttys002 claude', ' 30 1 0 100 ttys003 launchd'].join('\n'));
  assert.equal(shellKind({ pid: 11 }, null, procs), 'fish');
  assert.equal(shellKind({ pid: 21 }, null, procs), 'posix');
  assert.equal(shellKind({ pid: 31 }, null, procs), 'posix');
  assert.equal(shellKind({ pid: 31 }, { shellPid: 10 }, procs), 'fish');
});

test('parseArgs: --lazy and --shell', () => {
  const o = parseArgs(['wake', '--emit', '--lazy', '--shell', 'fish']);
  assert.equal(o.lazy, true); assert.equal(o.wakeShell, 'fish');
  assert.equal(parseArgs(['wake', '--shell', 'zsh']).wakeShell, 'posix');
});

test('resumeLine fish quoting', async () => {
  const { resumeLine } = await import('../src/wake.js');
  assert.equal(resumeLine({ resume: { cwd: "/tmp/it's", argv: ['claude', '--resume', 'a'] } }, 'fish'), `cd '/tmp/it\\'s' && 'claude' '--resume' 'a'`);
});

// ---------- how a sleeping tab calls agent-snooze back ----------
import { resolveSelfCommand, findOnPath, isEphemeralPath } from '../src/invoke.js';

test('invoke: uses `agent-snooze` when a real install is on PATH', () => {
  const r = resolveSelfCommand({ env: {}, bin: '/opt/x/bin/agent-snooze.js', execPath: '/usr/bin/node', which: () => '/usr/local/bin/agent-snooze' });
  assert.deepEqual(r, { cmd: 'agent-snooze', how: 'path' });
  const line = wakeTypedLine(recFor('x'), 'posix', r.cmd);
  assert.match(line, /eval "\$\(agent-snooze wake --emit --now\)"$/);
});

test('invoke: falls back to absolute node + script, quoted', () => {
  const r = resolveSelfCommand({ env: {}, bin: "/home/u/it's/bin/agent-snooze.js", execPath: '/usr/bin/node', which: () => null });
  assert.equal(r.how, 'absolute');
  assert.equal(r.cmd, `'/usr/bin/node' '/home/u/it'\\''s/bin/agent-snooze.js'`);
  assert.equal(r.warning, undefined);
});

test('invoke: npx cache path warns and recommends a global install', () => {
  const bin = '/home/u/.npm/_npx/1a2b3c/node_modules/agent-snooze/bin/agent-snooze.js';
  const r = resolveSelfCommand({ env: {}, bin, execPath: '/usr/bin/node', which: () => null });
  assert.equal(r.how, 'ephemeral');
  assert.match(r.warning, /npm i -g agent-snooze/);
  assert.ok(r.cmd.includes(bin), 'still works until the cache is cleaned');
  for (const p of [bin, '/tmp/bunx-501-agent-snooze/x.js', '/Users/u/Library/Caches/pnpm/dlx/abc/node_modules/agent-snooze/bin/agent-snooze.js']) assert.ok(isEphemeralPath(p), p);
  for (const p of ['/usr/local/lib/node_modules/agent-snooze/bin/agent-snooze.js', '/home/u/src/agent-snooze/bin/agent-snooze.js']) assert.ok(!isEphemeralPath(p), p);
});

test('invoke: findOnPath skips node_modules/.bin, npx cache entries and relative dirs', () => {
  const env = { PATH: ['rel/bin', '/home/u/.npm/_npx/9f/node_modules/.bin', '/home/u/proj/node_modules/.bin', '/opt/cache', '/usr/local/bin'].join(path.delimiter) };
  const exists = new Set(['/home/u/.npm/_npx/9f/node_modules/.bin/agent-snooze', '/home/u/proj/node_modules/.bin/agent-snooze', '/opt/cache/agent-snooze', '/usr/local/bin/agent-snooze', 'rel/bin/agent-snooze']);
  const real = (p) => (p === '/opt/cache/agent-snooze' ? '/home/u/.npm/_npx/9f/node_modules/agent-snooze/bin/agent-snooze.js' : p);
  assert.equal(findOnPath(env, { isExec: (p) => exists.has(p), realpath: real }), '/usr/local/bin/agent-snooze');
  assert.equal(findOnPath({ PATH: '/home/u/proj/node_modules/.bin' }, { isExec: (p) => exists.has(p), realpath: real }), null);
  assert.equal(findOnPath({}, { isExec: () => true, realpath: real }), null);
});

test('invoke: old parked tabs keep working (wake flags their typed lines use still parse)', () => {
  // Tabs parked by earlier builds typed `eval "$(<node> <script> wake --emit)"` or `... wake --emit --now`,
  // and hooks run `wake --emit --lazy --tty X [--shell fish]`.
  for (const argv of [['wake', '--emit'], ['wake', '--emit', '--now'], ['wake', '--emit', '--now', '--shell', 'fish'], ['wake', '--emit', '--lazy', '--tty', '/dev/ttys003'], ['wake', '--emit', '--lazy', '--shell', 'fish', '--tty', '/dev/ttys003']]) {
    const o = parseArgs(argv);
    assert.equal(o.cmd, 'wake'); assert.equal(o.emit, true);
  }
  // the hook snippet embeds whatever command it is given
  assert.match(initSnippet('zsh', { cmd: "'/usr/bin/node' '/x/bin/agent-snooze.js'" }), /eval "\$\('\/usr\/bin\/node' '\/x\/bin\/agent-snooze.js' wake --emit --lazy/);
});

// ---------- fair busy check (CPU) ----------
import { cpuBusy } from '../src/discover.js';
import { parseCpuTime, parsePsTimes, sampleCpu, parseLsofCwd } from '../src/proc.js';

test('busy CPU: idle status ignores a jumpy ps reading unless every fresh sample is > 20%', () => {
  let calls = 0;
  const sampler = (vals) => () => { calls++; return vals; };
  // the real case: pidfile says idle, ps said 9.5% -> not busy, no sampling needed under 20%
  assert.equal(cpuBusy({ psCpu: 9.5, statusIdle: true, pids: [1], sampleCpu: sampler([50, 50, 50]) }), null);
  assert.equal(calls, 0);
  // ps spiked to 42.1% but fresh samples are low -> idle
  assert.equal(cpuBusy({ psCpu: 42.1, statusIdle: true, pids: [1], sampleCpu: sampler([4.2, 3.5, 2.5]) }), null);
  // one high sample is not enough
  assert.equal(cpuBusy({ psCpu: 42.1, statusIdle: true, pids: [1], sampleCpu: sampler([80, 3, 90]) }), null);
  // sustained -> busy
  assert.match(cpuBusy({ psCpu: 60, statusIdle: true, pids: [1], sampleCpu: sampler([35, 40, 25]) }), /sustained 35% 40% 25%/);
  // no sampler available -> stay safe
  assert.match(cpuBusy({ psCpu: 42, statusIdle: true, pids: [1] }), /cpu 42.0%/);
  // no idle status from the agent: old conservative rule (> 5% is busy)
  assert.match(cpuBusy({ psCpu: 9.5, statusIdle: false, pids: [1], sampleCpu: sampler([0, 0, 0]) }), /cpu 9.5%/);
  assert.equal(cpuBusy({ psCpu: 4, statusIdle: false, pids: [1] }), null);
});

test('busy CPU: evaluate wires statusIdle + sampler; other busy signals still win', () => {
  const p = new Map(procs);
  p.set(9999, { pid: 9999, ppid: 1, cpu: 0, rssKb: 0, tty: null, name: 'node', comm: 'node' });
  p.set(401, { ...p.get(401), cpu: 42.1 });
  const ev = (sess, samples) => evaluate({ sessions: [sess], panes: [], procs: p, adapters: { claude: fakeAdapter({ [sess.pid]: NOW - 20 * DAY }) }, protect: protectedPids(p, 9999), days: 3, now: NOW, sampleCpu: () => samples })[0];
  assert.equal(ev(S(401), [4.2, 3.5, 4.0]).ok, true);
  assert.match(ev(S(401), [30, 30, 30]).reason, /cpu sustained/);
  assert.match(ev(S(401, { status: 'busy' }), [0, 0, 0]).reason, /agent status "busy"/);
  assert.match(ev(S(501), [0, 0, 0]).reason, /shell child/);
});

test('cpu sampling: ps TIME parsing and deltas per interval', () => {
  assert.equal(parseCpuTime('0:01.50'), 1.5);
  assert.equal(parseCpuTime('12:03.25'), 723.25);
  assert.equal(parseCpuTime('1:00:00'), 3600);
  assert.equal(parseCpuTime('2-00:00:01'), 172801);
  assert.equal(parseCpuTime('x'), null);
  assert.deepEqual([...parsePsTimes('  10   0:01.00\n  11 1:02.50\nbad\n')], [[10, 1], [11, 62.5]]);
  // two pids, 1s intervals: used 0.3s, 0.05s, 0.25s -> 30%, 5%, 25%; a pid that vanished is ignored
  const reads = [new Map([[1, 10], [2, 5]]), new Map([[1, 10.2], [2, 5.1]]), new Map([[1, 10.25]]), new Map([[1, 10.5], [2, 9]])];
  let t = 0;
  const out = sampleCpu([1, 2], { samples: 3, intervalMs: 1000, read: () => reads.shift(), sleep: () => { t += 1000; }, clock: () => t });
  assert.deepEqual(out, [30, 5, 25]);
  assert.deepEqual([...parseLsofCwd('p10\nfcwd\nn/Users/x/proj\np11\nfcwd\nn/tmp\n')], [[10, '/Users/x/proj'], [11, '/tmp']]);
});

test('adapters: statusIdle (claude pidfile idle; codex no open turn)', async () => {
  const claude = (await import('../src/agents/claude.js')).default;
  assert.equal(claude.statusIdle({ status: 'idle' }), true);
  assert.equal(claude.statusIdle({ status: 'busy' }), false);
  assert.equal(claude.statusIdle({ status: null }), false);
  const codex = (await import('../src/agents/codex.js')).default;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snz-cx-'));
  const f = path.join(dir, 'r.jsonl');
  const ev = (t) => JSON.stringify({ type: 'event_msg', payload: { type: t } });
  fs.writeFileSync(f, [ev('task_started'), ev('task_complete')].join('\n') + '\n');
  assert.equal(codex.statusIdle({ rollout: f }), true);
  fs.appendFileSync(f, ev('task_started') + '\n');
  assert.equal(codex.statusIdle({ rollout: f }), false);
  fs.rmSync(dir, { recursive: true });
});

// ---------- session-keyed state ----------
import { listParked, findParked, findByTty, pruneRunning, publicRecord, writeParked, removeParked, recordKey, upgradeRecord, hookParkedFile } from '../src/state.js';

const V1 = (tty, id, extra = {}) => ({
  v: 1, ttyKey: tty, tty: `/dev/${tty}`, agent: 'claude', sessionId: id, cwd: '/w/a',
  resume: { argv: ['claude', '--resume', id], cwd: '/w/a' }, label: 'lbl', idleDays: 5, pid: 123,
  pane: { connector: 'herdr', id: 't5' }, method: 'herdr', parkedAt: '2026-11-20T11:46:35.445Z', ...extra,
});
const ID1 = '11111111-2222-3333-4444-555555555555';
const ID2 = '66666666-7777-8888-9999-000000000000';

test('state: v1 tty-keyed records migrate on read to <agent>-<sessionId>.json', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'snz-st-'));
  const env = { AGENT_SNOOZE_HOME: home };
  const dir = path.join(home, 'parked');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'ttys003.json'), JSON.stringify(V1('ttys003', ID1)));
  fs.writeFileSync(path.join(dir, 'ttys004.json'), JSON.stringify(V1('ttys004', ID2)));
  // same session parked twice under two ttys: the newer wins
  fs.writeFileSync(path.join(dir, 'ttys009.json'), JSON.stringify(V1('ttys009', ID2, { parkedAt: '2026-11-25T00:00:00Z', label: 'newer' })));
  fs.writeFileSync(path.join(dir, 'garbage.json'), '{nope');
  const recs = listParked(env);
  assert.deepEqual(recs.map((r) => recordKey(r)), [`claude-${ID1}`, `claude-${ID2}`]);
  assert.equal(recs[1].label, 'newer');
  assert.deepEqual(fs.readdirSync(dir).sort(), [`claude-${ID1}.json`, `claude-${ID2}.json`, 'garbage.json']);
  const r = JSON.parse(fs.readFileSync(path.join(dir, `claude-${ID1}.json`), 'utf8'));
  assert.equal(r.v, 2); assert.equal(r.ttyKey, undefined); assert.equal(r.tty, '/dev/ttys003');
  assert.deepEqual(r.pane, { connector: 'herdr', id: 't5', label: null, shellPid: null });
  assert.equal(upgradeRecord({ nope: 1 }), null);
  // public shape for `parked --json`
  assert.deepEqual(Object.keys(publicRecord(recs[0])), ['agent', 'sessionId', 'cwd', 'label', 'connector', 'paneId', 'paneLabel', 'tty', 'parkedAt', 'reparkedAt', 'idleDays', 'method', 'resume']);
  assert.equal(publicRecord(recs[0]).paneId, 't5');
  fs.rmSync(home, { recursive: true });
});

test('state: find by session id / key / prefix; tty lookup only for records from this boot', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'snz-st-'));
  const env = { AGENT_SNOOZE_HOME: home };
  writeParked(V1('ttys003', ID1), env);
  assert.equal(findParked(ID1, env).sessionId, ID1);
  assert.equal(findParked(`claude-${ID1}`, env).sessionId, ID1);
  assert.equal(findParked('11111111', env).sessionId, ID1);
  assert.equal(findParked('1111', env), null); // too short
  assert.equal(findParked(ID2, env), null);
  const parked = Date.parse('2026-11-20T11:46:35.445Z');
  assert.equal(findByTty('/dev/ttys003', env, parked - 1000).sessionId, ID1); // same boot
  assert.equal(findByTty('ttys003', env, parked + 1000), null); // rebooted since: the tty means nothing now
  fs.rmSync(home, { recursive: true });
});

test('state: waking clears the record (and the hook marker); running again prunes it', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'snz-st-'));
  const env = { AGENT_SNOOZE_HOME: home };
  const rec = writeParked(V1('ttys003', ID1), env);
  writeParked(V1('ttys004', ID2), env);
  const m = hookParkedFile(rec.tty, env);
  fs.mkdirSync(path.dirname(m), { recursive: true });
  fs.writeFileSync(m, `4242 ${recordKey(rec)}\n`);
  removeParked(rec, env);
  assert.equal(findParked(ID1, env), null);
  assert.ok(!fs.existsSync(m));
  const logged = [];
  const gone = pruneRunning([{ agent: 'claude', sessionId: ID2 }, { agent: 'codex', sessionId: ID1 }], env, (l) => logged.push(l));
  assert.equal(gone.length, 1);
  assert.equal(listParked(env).length, 0);
  assert.match(logged[0], /UNPARK claude 6666/);
  fs.rmSync(home, { recursive: true });
});

test('wake --session: resolves the record, prints the resume line, clears the record; --dismiss too', async () => {
  const { wake } = await import('../src/wake.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'snz-st-'));
  const env = { AGENT_SNOOZE_HOME: home };
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'snz-cwd-'));
  writeParked(V1('ttys003', ID1, { cwd, resume: { argv: ['claude', '--resume', ID1], cwd }, pane: null }), env);
  writeParked(V1('ttys004', ID2, { pane: null }), env);
  const out = [];
  const orig = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = (c) => { out.push(String(c)); return true; };
  process.stderr.write = () => true;
  let code, code2, code3;
  try {
    code = await wake({ session: `claude-${ID1}`, emit: true, now: true, env, log: () => {} });
    code2 = await wake({ session: ID1, emit: true, now: true, env, log: () => {} });
    code3 = await wake({ session: ID2, dismiss: true, env, log: () => {} });
  } finally { process.stdout.write = orig; process.stderr.write = origErr; }
  assert.equal(code, 0);
  assert.ok(out.join('').includes(`&& 'claude' '--resume' '${ID1}'`));
  assert.equal(code2, 1); // already woken
  assert.equal(code3, 0);
  assert.equal(listParked(env).length, 0);
  fs.rmSync(home, { recursive: true }); fs.rmSync(cwd, { recursive: true });
});

test('wake line names the session, so it works on any tty (after repark)', () => {
  const rec = { ...recFor('x'), sessionId: ID1 };
  assert.match(wakeTypedLine(rec, 'posix', 'CMD'), new RegExp(`eval "\\$\\(CMD wake --emit --now --session claude-${ID1}\\)"$`));
  assert.match(wakeTypedLine(rec, 'fish', 'CMD'), new RegExp(`eval \\(CMD wake --emit --now --session claude-${ID1} --shell fish\\)$`));
  assert.match(wakeTypedLine({ ...rec, sessionId: "x'; rm -rf ~" }, 'posix', 'CMD'), /--session 'claude-x'\\''; rm -rf ~'/);
});

test('hook snippets (v2): marker "<pid> v2", parked marker read with builtins, wake by session', () => {
  for (const sh of ['zsh', 'bash', 'fish']) {
    const s = initSnippet(sh, { cmd: 'agent-snooze' });
    assert.match(s, /v2/);
    assert.match(s, /\.parked/);
    assert.match(s, /agent-snooze wake --emit --lazy (--shell fish )?--session/);
    assert.match(s, /wake --dismiss --session/);
  }
});

test('hook snippet (zsh + bash, real shells): fires only in the shell that owns the marker', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'snz-hk-'));
  const fake = path.join(home, 'fake.sh');
  fs.writeFileSync(fake, '#!/bin/sh\necho "echo LAZY:$*"\n', { mode: 0o755 });
  for (const sh of ['zsh', 'bash']) {
    const snippet = initSnippet(sh, { cmd: shq(fake) });
    // force a key (no tty in tests), then run the precmd once with our pid / another pid in the marker
    const prog = (pidExpr) => `${snippet}\n_agent_snooze_key=ttys777; mkdir -p "$_agent_snooze_dir/hooks"; echo "${pidExpr} claude-${ID1}" > "$_agent_snooze_dir/hooks/ttys777.parked"; _agent_snooze_precmd`;
    const mine = spawnSync(sh, ['-c', prog('$$')], { encoding: 'utf8', env: { ...process.env, AGENT_SNOOZE_HOME: home } });
    assert.match(mine.stdout, new RegExp(`LAZY:wake --emit --lazy --session claude-${ID1}`), `${sh}: ${mine.stderr}`);
    const other = spawnSync(sh, ['-c', prog('1')], { encoding: 'utf8', env: { ...process.env, AGENT_SNOOZE_HOME: home } });
    assert.equal(other.stdout, '', `${sh}: another shell's marker must not fire`);
  }
  fs.rmSync(home, { recursive: true });
});

// ---------- repark ----------
import { matchRecords, alreadyShowing, stripZz, repark as reparkRun } from '../src/repark.js';

const R2 = (id, extra = {}) => upgradeRecord(V1('ttys003', id, extra));
const idRp = (p) => p;

test('repark matching: pane id first (cwd must agree), then cwd + label; ambiguity is skipped', () => {
  const recA = R2(ID1, { cwd: '/w/a', pane: { connector: 'herdr', id: 't5', label: 'Space / agent-a' } });
  const recB = R2(ID2, { cwd: '/w/b', pane: { connector: 'tmux', id: '%9', label: 's:0.0' } });
  const panes = [
    { connector: 'herdr', id: 't5', cwd: '/w/a', label: 'Space / 💤 agent-a' },
    { connector: 'tmux', id: '%9', cwd: '/elsewhere', label: 'x:1.0' }, // same id after reboot, different tab
    { connector: 'tmux', id: '%2', cwd: '/w/b', label: 's:0.0' },
  ];
  const m = matchRecords([recA, recB], panes, { rp: idRp });
  assert.equal(m[0].pane.id, 't5'); assert.equal(m[0].how, 'pane id');
  assert.equal(m[1].pane.id, '%2'); assert.equal(m[1].how, 'cwd + label');
  // two candidate tabs: never guess
  const amb = matchRecords([recB], [{ connector: 'tmux', id: '%2', cwd: '/w/b', label: 's:0.0' }, { connector: 'tmux', id: '%3', cwd: '/w/b', label: 's:0.0' }], { rp: idRp });
  assert.match(amb[0].reason, /not guessing/);
  assert.match(matchRecords([recB], [], { rp: idRp })[0].reason, /no matching tab/);
  // one pane is never given to two records
  const twins = matchRecords([R2(ID1, { cwd: '/w/b', pane: { connector: 'tmux', id: '%1', label: 's:0.0' } }), recB], [{ connector: 'tmux', id: '%2', cwd: '/w/b', label: 's:0.0' }], { rp: idRp });
  assert.equal(twins[0].pane.id, '%2'); assert.equal(twins[1].pane, null);
  assert.equal(stripZz('Space / 💤 agent'), 'Space / agent');
});

test('repark: already-showing check (same boot + same pane + same shell pid)', () => {
  const parked = Date.parse('2026-11-20T11:46:35.445Z');
  const rec = R2(ID1, { pane: { connector: 'tmux', id: '%1', shellPid: 50 } });
  assert.equal(alreadyShowing(rec, { connector: 'tmux', id: '%1', shellPid: 50 }, parked - 1), true);
  assert.equal(alreadyShowing(rec, { connector: 'tmux', id: '%1', shellPid: 77 }, parked - 1), false); // new shell
  assert.equal(alreadyShowing(rec, { connector: 'tmux', id: '%1', shellPid: 50 }, parked + 1), false); // rebooted
  assert.equal(alreadyShowing(R2(ID1), { connector: 'herdr', id: 't5', shellPid: 9 }, parked - 1), true); // 0.1 record: assume yes
});

test('repark: dry run types nothing; --apply types the session line, updates tty/pane, only at a shell', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'snz-rp-'));
  const env = { AGENT_SNOOZE_HOME: home, AGENT_SNOOZE_TMUX: '/fake/tmux' };
  const rec = writeParked(R2(ID1, { cwd: '/w/a', pane: { connector: 'tmux', id: '%1', label: 's:0.0', shellPid: 1 } }), env);
  const rec2 = writeParked(R2(ID2, { cwd: '/w/b', pane: { connector: 'tmux', id: '%7', label: 's:1.0', shellPid: 1 } }), env);
  const panes = [
    { connector: 'tmux', id: '%4', shellPid: 900, tty: '/dev/ttys010', cwd: '/w/a', label: 's:0.0', current: 'zsh' },
    { connector: 'tmux', id: '%5', shellPid: 901, tty: '/dev/ttys011', cwd: '/w/b', label: 's:1.0', current: 'vim' },
  ];
  const calls = [];
  const fakeRun = (cmd, args) => {
    if (cmd === 'ps') return { ok: true, stdout: args.includes('pid=,args=') ? '  900 -zsh\n' : '  900 Ss+ -zsh\n', stderr: '' };
    calls.push(args.join(' '));
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) return { ok: true, stdout: args.includes('%5') ? 'vim\n' : 'zsh\n', stderr: '' };
    if (args[0] === 'display-message') return { ok: true, stdout: '', stderr: '' };
    return { ok: true, stdout: '', stderr: '' };
  };
  const log = [];
  const ps = parsePs(' 900 1 0 100 ttys010 -zsh\n 901 1 0 100 ttys011 -zsh\n');
  reparkRun({ records: [rec, rec2], panes, procs: ps, env, run: fakeRun, log: (l) => log.push(l), apply: false, boot: 0 });
  assert.ok(!calls.some((c) => c.startsWith('send-keys')), 'dry run types nothing');
  assert.ok(log.some((l) => /WOULD-REPARK claude 11111111 .*tmux %4/.test(l)));
  assert.ok(log.some((l) => /SKIP claude 66666666 .*not at a plain shell \(vim\)/.test(l)));
  calls.length = 0;
  reparkRun({ records: [rec, rec2], panes, procs: ps, env, run: fakeRun, log: (l) => log.push(l), apply: true, boot: 0, gate: { stableMs: 0, sleep: () => {} } });
  const typed = calls.find((c) => c.startsWith('send-keys -t %4 -l'));
  assert.ok(typed && typed.includes(`--session claude-${ID1}`), typed);
  const after = findParked(ID1, env);
  assert.equal(after.tty, '/dev/ttys010'); assert.equal(after.pane.id, '%4'); assert.equal(after.pane.shellPid, 900);
  assert.ok(after.reparkedAt);
  assert.equal(findParked(ID2, env).pane.id, '%7'); // untouched
  fs.rmSync(home, { recursive: true });
});

// ---------- tab marks ----------
import tmuxConn from '../src/terminals/tmux.js';
import herdrConn, { parseAppTabs } from '../src/terminals/herdr.js';

test('tab mark: tmux renames a single-pane window and restores it (automatic-rename back on)', () => {
  const env = { AGENT_SNOOZE_TMUX: '/fake/tmux' };
  const calls = [];
  let name = 'zsh';
  const r = (cmd, args) => {
    calls.push(args);
    if (args[0] === 'display-message' && args[args.length - 1].includes('window_panes')) return { ok: true, stdout: `@3\u001f${name}\u001f1\u001f1\n`, stderr: '' };
    if (args[0] === 'display-message') return { ok: true, stdout: name + '\n', stderr: '' };
    if (args[0] === 'rename-window') { name = args[3]; return { ok: true, stdout: '', stderr: '' }; }
    return { ok: true, stdout: '', stderr: '' };
  };
  const mark = tmuxConn.mark({ id: '%1' }, { label: 'my-agent' }, { run: r, env });
  assert.deepEqual(mark, { kind: 'tmux-window', windowId: '@3', orig: 'zsh', auto: true, shown: '💤 my-agent' });
  assert.equal(name, '💤 my-agent');
  assert.equal(tmuxConn.unmark({}, mark, { run: r, env }), true);
  assert.deepEqual(calls[calls.length - 1], ['set-option', '-w', '-t', '@3', 'automatic-rename', 'on']);
  name = 'renamed by user';
  assert.equal(tmuxConn.unmark({}, mark, { run: r, env }), false);
});

test('tab mark: herdr renames a named single-terminal tab via herdr-app and restores it', () => {
  const env = { AGENT_SNOOZE_HERDR: '/fake/hc', AGENT_SNOOZE_HERDR_APP: '/fake/app' };
  let tabName = 'agent-a';
  const lsJson = (terms = ['t5']) => JSON.stringify({ spaces: [{ id: 'sp1', name: 'S', tabs: [{ id: 'tb1', name: tabName, terminals: terms.map((t) => ({ terminal: t })) }] }] });
  let terms = ['t5'];
  const renames = [];
  const r = (cmd, args) => {
    if (cmd === '/fake/app' && args[0] === 'ls') return { ok: true, stdout: lsJson(terms), stderr: '' };
    if (cmd === '/fake/app' && args[0] === 'do') { renames.push(args[args.length - 1]); tabName = args[args.length - 1]; return { ok: true, stdout: '{"ok":true}', stderr: '' }; }
    return { ok: false, stdout: '', stderr: 'unexpected' };
  };
  assert.deepEqual(parseAppTabs(lsJson()), [{ id: 'tb1', name: 'agent-a', terminals: ['t5'] }]);
  const mark = herdrConn.mark({ id: 't5', tabId: 'tb1' }, {}, { run: r, env });
  assert.deepEqual(mark, { kind: 'herdr-tab', tabId: 'tb1', orig: 'agent-a', shown: '💤 agent-a' });
  assert.equal(herdrConn.unmark({}, mark, { run: r, env }), true);
  assert.deepEqual(renames, ['💤 agent-a', 'agent-a']);
  terms = ['t5', 't6']; // shared tab: leave it alone
  assert.equal(herdrConn.mark({ id: 't5', tabId: 'tb1' }, {}, { run: r, env }), null);
});

// ---------- schedule ----------
import { plistText, cronLine, LABEL, schedule as scheduleCmd } from '../src/schedule.js';

test('schedule: LaunchAgent plist runs absolute node + script daily at 10:00, logs to the state dir', () => {
  const xml = plistText({ days: 3, execPath: '/usr/local/bin/node', bin: '/x/bin/agent-snooze.js', env: { PATH: '/usr/bin:/a&b', AGENT_SNOOZE_HOME: '/h/.as' } });
  assert.equal(LABEL, 'dev.agent-snooze.daily');
  assert.match(xml, /<string>\/usr\/local\/bin\/node<\/string>\s*<string>\/x\/bin\/agent-snooze.js<\/string>\s*<string>--apply<\/string>\s*<string>--days<\/string>\s*<string>3<\/string>/);
  assert.match(xml, /<key>Hour<\/key>\s*<integer>10<\/integer>\s*<key>Minute<\/key>\s*<integer>0<\/integer>/);
  assert.match(xml, /\/h\/.as\/daily.log/);
  assert.match(xml, /\/usr\/bin:\/a&amp;b/);
  if (spawnSync('plutil', ['-help']).error === undefined) {
    const f = path.join(os.tmpdir(), `snz-${process.pid}.plist`);
    fs.writeFileSync(f, xml);
    assert.equal(spawnSync('plutil', ['-lint', f]).status, 0, 'plist is valid');
    fs.unlinkSync(f);
  }
  assert.equal(cronLine({ days: 3, execPath: '/usr/bin/node', bin: '/x/a.js', env: { AGENT_SNOOZE_HOME: '/h' } }), `0 10 * * * '/usr/bin/node' '/x/a.js' '--apply' '--days' '3' >> '/h/daily.log' 2>&1`);
});

test('schedule: on/off/status with a fake launchctl and a temp home (macOS path), cron line elsewhere', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'snz-sch-'));
  const env = { AGENT_SNOOZE_HOME: path.join(home, '.as'), PATH: '/usr/bin' };
  const calls = [];
  let loaded = false;
  const r = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (args[0] === 'bootstrap') loaded = true;
    if (args[0] === 'bootout') loaded = false;
    if (args[0] === 'print') return { ok: loaded, stdout: '', stderr: '' };
    return { ok: true, stdout: '', stderr: '' };
  };
  const out = [];
  assert.equal(scheduleCmd('on', { platform: 'darwin', run: r, env, home, out: (l) => out.push(l) }), 0);
  const file = path.join(home, 'Library', 'LaunchAgents', 'dev.agent-snooze.daily.plist');
  assert.ok(fs.existsSync(file));
  assert.ok(calls.some((c) => c[1] === 'bootstrap'));
  scheduleCmd('status', { platform: 'darwin', run: r, env, home, out: (l) => out.push(l) });
  assert.match(out.join('\n'), /on: daily at 10:00/);
  scheduleCmd('off', { platform: 'darwin', run: r, env, home, out: (l) => out.push(l) });
  assert.ok(!fs.existsSync(file));
  out.length = 0;
  scheduleCmd('status', { platform: 'darwin', run: r, env, home, out: (l) => out.push(l) });
  assert.equal(out[0], 'off');
  out.length = 0;
  scheduleCmd('on', { platform: 'linux', run: r, env, home, out: (l) => out.push(l) });
  assert.match(out[0], /crontab -e[\s\S]*0 10 \* \* \*/);
  fs.rmSync(home, { recursive: true });
});

test('parseArgs: new commands', () => {
  assert.equal(parseArgs(['parked', '--json']).cmd, 'parked');
  assert.equal(parseArgs(['parked', '--json']).json, true);
  assert.equal(parseArgs(['list']).cmd, 'parked');
  const ip = parseArgs(['is-parked', ID1]);
  assert.equal(ip.cmd, 'is-parked'); assert.equal(ip.arg, ID1);
  const rp = parseArgs(['repark', '--apply']);
  assert.equal(rp.cmd, 'repark'); assert.equal(rp.apply, true);
  const sc = parseArgs(['schedule', 'on', '--days', '5']);
  assert.equal(sc.cmd, 'schedule'); assert.equal(sc.arg, 'on'); assert.equal(sc.days, 5);
  const w = parseArgs(['wake', '--emit', '--now', '--session', `claude-${ID1}`]);
  assert.equal(w.session, `claude-${ID1}`);
  assert.equal(parseArgs(['wake', '--dismiss', '--session', 'x']).dismiss, true);
});

// ---------- tab names: cmux custom title, Claude /rename, cmux rename in the wait line ----------
import { cmuxPanelsById, claudeRenameName, pickLabel } from '../src/names.js';

test('cmuxPanelsById: names by panel id (the surface UUID), never by tty', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snz-'));
  const f = path.join(dir, 'session.json');
  fs.writeFileSync(f, JSON.stringify({ windows: [{ tabManager: { workspaces: [{ panels: [
    { id: 'b0a13ecb-fe9a-4935-9180-40a0dc262db6', ttyName: 'ttys033', customTitle: 'DD', title: 'DD' },
    { id: 'X2', ttyName: 'ttys034', customTitle: null, title: 'auto' },
    { ttyName: 'ttys035', customTitle: 'no id' },
  ] }] } }] }));
  const m = cmuxPanelsById({ AGENT_SNOOZE_CMUX_SESSION_FILE: f });
  assert.equal(m.get('B0A13ECB-FE9A-4935-9180-40A0DC262DB6').customTitle, 'DD');
  assert.equal(m.get('X2').customTitle, null);
  assert.equal(m.size, 2, 'a panel without id is ignored');
  assert.equal(cmuxPanelsById({ AGENT_SNOOZE_CMUX_SESSION_FILE: path.join(dir, 'nope') }).size, 0);
  fs.rmSync(dir, { recursive: true });
});

test('claudeRenameName: last custom-title wins; missing file is null', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snz-'));
  const f = path.join(dir, 't.jsonl');
  fs.writeFileSync(f, ['{"type":"user"}', '{"type":"custom-title","customTitle":"old","sessionId":"s"}', '{"type":"agent-name","agentName":"old"}',
    '{"type":"custom-title","customTitle":"arctic-dev","sessionId":"s"}', '{"type":"user","message":"mentions custom-title"}'].join('\n'));
  assert.equal(claudeRenameName(f), 'arctic-dev');
  assert.equal(claudeRenameName(path.join(dir, 'nope')), null);
  assert.equal(claudeRenameName(null), null);
  fs.rmSync(dir, { recursive: true });
});

test('pickLabel: tab name > /rename > fallback', () => {
  assert.deepEqual(pickLabel({ tabName: 'DD', renameName: 'r', fallback: 'f' }), { label: 'DD', tabName: 'DD' });
  assert.deepEqual(pickLabel({ tabName: null, renameName: 'r', fallback: 'f' }), { label: 'r', tabName: null });
  assert.deepEqual(pickLabel({ fallback: 'f' }), { label: 'f', tabName: null });
});

test('wake line with a cmux tab name: cmux rename-tab before and after Enter, only inside cmux; real zsh/bash with a fake cmux', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snz-'));
  const fake = path.join(dir, 'fake.sh');
  fs.writeFileSync(fake, '#!/bin/sh\necho "echo RESUMED"\n', { mode: 0o755 });
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
  const log = path.join(dir, 'cmux.log');
  fs.writeFileSync(path.join(bin, 'cmux'), `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done >> '${log}'\necho ---- >> '${log}'\n`, { mode: 0o755 });
  const rec = { label: 'DD', tabName: "D'D", agent: 'claude', idleDays: 4 };
  for (const sh of ['zsh', 'bash']) {
    fs.rmSync(log, { force: true });
    const line = wakeTypedLine(rec, 'posix', shq(fake));
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, CMUX_SURFACE_ID: 'S1' };
    const r = spawnSync(sh, ['-c', line], { input: '\n', encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /RESUMED/);
    assert.equal(fs.readFileSync(log, 'utf8'), "rename-tab\n--surface\nS1\n💤 D'D\n----\nrename-tab\n--surface\nS1\nD'D\n----\n", `${sh}: set then restore`);
    // outside cmux: no cmux call at all
    fs.rmSync(log, { force: true });
    const { CMUX_SURFACE_ID: _x, ...clean } = env;
    const r2 = spawnSync(sh, ['-c', line], { input: '\n', encoding: 'utf8', env: clean });
    assert.equal(r2.status, 0); assert.ok(!fs.existsSync(log), `${sh}: no cmux call outside cmux`);
    // cmux missing from PATH and from the app path: line still succeeds and stays quiet
    const r3 = spawnSync(sh, ['-c', line], { input: '\n', encoding: 'utf8', env: { ...process.env, PATH: '/usr/bin:/bin', CMUX_SURFACE_ID: 'S1' } });
    assert.equal(r3.status, 0, r3.stderr); assert.ok(!/not found|No such/i.test(r3.stderr + r3.stdout.replace(/RESUMED/, '')));
  }
  assert.ok(!wakeTypedLine(recFor('x'), 'posix', 'C').includes('rename-tab'), 'no tab name, no cmux call');
  assert.match(wakeTypedLine(rec, 'fish', 'C'), /if test -n "\$CMUX_SURFACE_ID"; begin; cmux rename-tab --surface "\$CMUX_SURFACE_ID" '💤 D\\'D'; or /);
  fs.rmSync(dir, { recursive: true });
});

// ---------- 0.2.4: never type into an agent the terminal restarted ----------
import { ttyState, typeGate, paneCheck, snooze as snoozeOne } from '../src/park.js';

// ps -t output for a tty, as two calls: comm (pid stat comm) and args (pid args).
const psTty = (rows) => (cmd, args) => {
  if (cmd !== 'ps') return { ok: true, stdout: '', stderr: '' };
  if (!rows.length) return { ok: false, stdout: '', stderr: '' };
  const wantArgs = args.includes('pid=,args=');
  return { ok: true, stdout: rows.map((r) => (wantArgs ? `${r[0]} ${r[3] ?? r[2]}` : `${r[0]} ${r[1]} ${r[2]}`)).join('\n') + '\n', stderr: '' };
};

test('ttyState: plain shell is ready; claude/codex anywhere or node in front is an agent; resume scripts are not ready', () => {
  const login = [31969, 'Ss', '/usr/bin/login', '/usr/bin/login -flp bo /bin/bash --noprofile --norc -c exec -l /bin/zsh /T/cmux-surface-resume/claude-B06B.zsh'];
  assert.equal(ttyState('/dev/ttys050', { run: psTty([login, [31990, 'S+', '-/bin/zsh', '-/bin/zsh']]) }).state, 'ready');
  // the incident: cmux ran `claude --resume` again in the tab
  const back = ttyState('ttys050', { run: psTty([login, [31990, 'S', '-/bin/zsh'], [40001, 'S+', 'claude', 'claude --resume f73aaed9']]) });
  assert.equal(back.state, 'agent'); assert.match(back.why, /claude pid 40001/);
  assert.equal(ttyState('ttys050', { run: psTty([[1, 'S+', '-zsh'], [2, 'S', '/opt/x/codex']]) }).state, 'agent', 'codex in the background still counts');
  assert.equal(ttyState('ttys050', { run: psTty([[1, 'S', '-zsh'], [2, 'S+', 'node', 'node /usr/local/bin/codex']]) }).state, 'agent');
  assert.equal(ttyState('ttys050', { run: psTty([[1, 'S+', '-zsh'], [2, 'S', 'node', 'node mcp-server.js']]) }).state, 'ready', 'a leftover background node (MCP server) is not an agent');
  assert.equal(ttyState('ttys050', { run: psTty([[1, 'S', '-zsh'], [2, 'S+', 'vim']]) }).state, 'busy');
  // cmux's resume script and `zsh -lic '... claude --resume'` are a shell about to start an agent
  assert.equal(ttyState('ttys050', { run: psTty([[1, 'S+', 'zsh', '/bin/zsh /var/T/cmux-surface-resume/claude-B06BEBDF-7709.zsh']]) }).state, 'busy');
  assert.equal(ttyState('ttys050', { run: psTty([[1, 'S+', 'zsh', `zsh -lic { cd -- '/w' ; } && 'claude' '--resume' 'f73a'`]]) }).state, 'busy');
  assert.equal(ttyState('ttys050', { run: psTty([[1, 'S+', 'zsh', '-zsh /Users/bo/.claude/x']]) }).state, 'ready', '.claude in a path is not an agent');
  assert.equal(ttyState('ttys050', { run: psTty([]) }).state, 'unknown');
  assert.equal(ttyState(null, { run: psTty([[1, 'S+', 'zsh']]) }).state, 'unknown');
  assert.equal(ttyState('ttys050', { run: psTty([[1, 'S+', 'zsh']]), killedPid: 7, isAlive: () => true }).state, 'agent', 'the killed pid still alive');
});

test('typeGate: needs a steady ready; any agent sighting returns at once; gives up after the wait', () => {
  const clock = () => { let t = 0; return { now: () => t, sleep: (ms) => { t += ms; } }; };
  const seq = (states) => { let i = 0; return () => ({ state: states[Math.min(i++, states.length - 1)], why: 'x' }); };
  let c = clock();
  assert.equal(typeGate({ check: seq(['busy', 'ready']), waitMs: 5000, stableMs: 1500, ...c }).state, 'ready');
  assert.ok(c.now() >= 1750, 'waited for the steady window');
  c = clock();
  assert.equal(typeGate({ check: seq(['ready', 'ready', 'ready', 'agent']), waitMs: 5000, stableMs: 1500, ...c }).state, 'agent', 'relaunch inside the window wins');
  c = clock();
  assert.equal(typeGate({ check: seq(['ready', 'busy', 'ready']), waitMs: 0, stableMs: 1000, ...c }).state, 'timeout', 'a break restarts the window');
  c = clock();
  assert.equal(typeGate({ check: seq(['busy']), waitMs: 2000, stableMs: 500, ...c }).state, 'timeout');
});

// A fake connector + fake tty that change over (fake) time, to replay the cmux race.
function raceSetup({ relaunchAtMs = null, beforeClose = null } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'snz-race-'));
  const env = { AGENT_SNOOZE_HOME: home, AGENT_SNOOZE_CMUX_SESSION_FILE: path.join(home, 'none.json') };
  let t = 0, killedAt = null;
  const typed = [], logs = [], calls = [];
  const run = (cmd, args) => {
    const shell = [31990, 'S+', '-/bin/zsh', '-/bin/zsh'];
    const agentBack = relaunchAtMs != null && killedAt != null && t >= killedAt + relaunchAtMs;
    const rows = killedAt == null ? [[32064, 'S+', 'claude']] : agentBack ? [[31990, 'S', '-/bin/zsh'], [40001, 'S+', 'claude', 'claude --resume f73a']] : [shell];
    return psTty(rows)(cmd, args);
  };
  const conn = {
    name: 'fakecmux', canType: true,
    atShell: () => true, // the connector alone is fooled by a quick relaunch: the gate must not rely on it
    typeLine: (pane, text) => { typed.push({ at: t, text }); return { ok: true }; },
    ...(beforeClose ? { beforeClose: (...a) => { calls.push('beforeClose'); return beforeClose(...a); } } : {}),
  };
  const c = {
    session: { agent: 'claude', pid: 32064, sessionId: '7fc7b64c-7789-43b6-a5ac-b3a9c28f0b04', tty: '/dev/ttys050', cwd: '/w' },
    pane: { connector: 'fakecmux', id: 'surface:2', tty: '/dev/ttys050', label: 'TEST NAME' },
    adapter: { resumeCommand: (s) => ({ argv: ['claude', '--resume', s.sessionId], cwd: '/w' }), recheck: () => null },
    idle: 55.7, memMb: 283,
  };
  const opts = {
    procs: new Map(), env, log: (l) => logs.push(l), run,
    isAlive: () => killedAt == null, close: () => { calls.push('close'); killedAt = t; return { ok: true, ms: 0 }; },
    connector: (p) => (p?.connector === 'fakecmux' ? conn : null),
    sleep: (ms) => { t += ms; }, now: () => t, waitMs: 10_000, stableMs: 1500,
  };
  return { c, opts, typed, logs, calls, home, env };
}

test('RACE: terminal relaunches the agent 1s after it exits -> nothing typed, ABORT-PARK, record removed, hint', () => {
  const r = raceSetup({ relaunchAtMs: 1000 });
  const res = snoozeOne(r.c, r.opts);
  assert.equal(res.ok, false); assert.equal(res.aborted, 'relaunched'); assert.match(res.hint, /restart|again/i);
  assert.equal(r.typed.length, 0, 'NOTHING typed into the relaunched agent');
  assert.ok(r.logs.some((l) => /^ABORT-PARK claude pid 32064 .*terminal relaunched the agent .*claude pid 40001/.test(l)), r.logs.join('\n'));
  assert.equal(findParked('7fc7b64c', r.env), null, 'parked record removed');
  fs.rmSync(r.home, { recursive: true });
});

test('RACE: relaunch right at the end of the steady window is still caught (last check is right before typing)', () => {
  const r = raceSetup({ relaunchAtMs: 1500 });
  const res = snoozeOne(r.c, r.opts);
  assert.equal(r.typed.length, 0); assert.equal(res.aborted, 'relaunched');
  fs.rmSync(r.home, { recursive: true });
});

test('RACE: no relaunch -> types once, after the shell was steady for 1.5s; beforeClose runs before SIGTERM', () => {
  const r = raceSetup({ beforeClose: () => 'cleared the cmux resume binding' });
  const res = snoozeOne(r.c, r.opts);
  assert.equal(res.ok, true); assert.equal(r.typed.length, 1);
  assert.ok(r.typed[0].at >= 1500, `typed at ${r.typed[0].at}ms`);
  assert.match(r.typed[0].text, /--session claude-7fc7b64c/);
  assert.deepEqual(r.calls, ['beforeClose', 'close'], 'binding cleared before the agent is closed');
  assert.ok(r.logs.some((l) => /cleared the cmux resume binding/.test(l)));
  assert.ok(findParked('7fc7b64c', r.env), 'record kept');
  fs.rmSync(r.home, { recursive: true });
});

test('cmux beforeClose: verifies, then clears the tab resume binding by surface UUID; failure is a warning, not a stop', () => {
  const env = { AGENT_SNOOZE_CMUX: '/bin/cmux' };
  const procs = [{ pid: 10, tty: 'ttys050', stat: 'Ss', comm: '-zsh', surf: SA }, { pid: 11, tty: 'ttys050', stat: 'S+', comm: 'claude', surf: SA }];
  const pane = { connector: 'cmux', id: SA, tty: '/dev/ttys050', workspace: 'CCCCCCCC-0000-4000-8000-000000000003' };
  const w = cmuxWorld(procs);
  assert.match(cmux.beforeClose(pane, { run: w.run, env, pid: 11 }), /cleared/);
  assert.deepEqual(w.cmuxCalls[0], ['surface', 'resume', 'clear', '--surface', SA, '--workspace', pane.workspace]);
  const w2 = cmuxWorld(procs);
  assert.match(cmux.beforeClose({ ...pane, id: SB }, { run: w2.run, env, pid: 11 }), /ABORT-PARK: cannot verify cmux tab/);
  assert.deepEqual(w2.cmuxCalls, [], 'binding of another tab is never cleared');
  const w3 = cmuxWorld(procs, { failCmux: true });
  assert.match(cmux.beforeClose(pane, { run: w3.run, env, pid: 11 }), /^WARN .*Broken pipe/);
  assert.match(cmux.relaunchHint, /autoResumeAgentSessions/);
});

test('repark: will not type into a tab where an agent runs (even if the connector says shell)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'snz-rp2-'));
  const env = { AGENT_SNOOZE_HOME: home, AGENT_SNOOZE_TMUX: '/fake/tmux' };
  const rec = writeParked(R2(ID1, { cwd: '/w/a', pane: { connector: 'tmux', id: '%1', label: 's:0.0', shellPid: 1 } }), env);
  const panes = [{ connector: 'tmux', id: '%4', shellPid: 900, tty: '/dev/ttys010', cwd: '/w/a', label: 's:0.0', current: 'zsh' }];
  const calls = [];
  const run = (cmd, args) => {
    if (cmd === 'ps') return psTty([[900, 'S', '-zsh'], [901, 'S+', 'claude']])(cmd, args);
    calls.push(args.join(' '));
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) return { ok: true, stdout: 'zsh\n', stderr: '' };
    return { ok: true, stdout: '', stderr: '' };
  };
  const log = [];
  reparkRun({ records: [rec], panes, procs: new Map(), env, run, log: (l) => log.push(l), apply: true, boot: 0, gate: { stableMs: 0, sleep: () => {} } });
  assert.ok(!calls.some((c) => c.startsWith('send-keys')), 'nothing typed');
  assert.ok(log.some((l) => /SKIP .*not typing \(claude pid 901/.test(l)), log.join('\n'));
  fs.rmSync(home, { recursive: true });
});

// ---------- 0.3.0: cmux on by default, repark after a cmux restart ----------
test('cmux: on by default inside cmux, opt-out env, hint outside cmux says "run from a cmux tab"', () => {
  const env = { PATH: '', AGENT_SNOOZE_CMUX: '/bin/cmux', CMUX_SURFACE_ID: 'x', AGENT_SNOOZE_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'as-')) };
  const run = (cmd) => ({ ok: cmd === 'pgrep', stdout: '1\n', stderr: '' });
  assert.equal(cmux.available({ run, env }), true, 'on by default since 0.3.3');
  assert.equal(cmux.available({ run, env: { ...env, AGENT_SNOOZE_EXPERIMENTAL_CMUX: '1' } }), true);
  assert.equal(cmux.available({ run, env: { ...env, AGENT_SNOOZE_DISABLE_CMUX: '1' } }), false);
  assert.equal(cmux.available({ run, env: { ...env, AGENT_SNOOZE_EXPERIMENTAL_CMUX: '0' } }), true, 'old flag ignored');
});

test('matchRecords (cmux): renamed surface ids match by tab name + cwd; 💤 prefix ignored; collisions and wrong-name id reuse are skipped', () => {
  const rec = (id, name, cwd, surf) => R2(id, { cwd, tabName: name, label: name, pane: { connector: 'cmux', id: surf, label: name } });
  const A = rec(ID1, 'Alpha', '/w/a', 'surface:2');
  const B = rec(ID2, 'Beta', '/w/b', 'surface:3');
  const C = rec('99999999-0000-0000-0000-000000000000', 'Dup', '/w/c', 'surface:4');
  const D = rec('88888888-0000-0000-0000-000000000000', 'Delta', '/w/d', 'surface:5');
  const cm = (id, label, cwd, extra = {}) => ({ connector: 'cmux', id, label, tabName: label, cwd, ...extra });
  const panes = [
    cm('surface:7', '💤 Alpha', '/w/a'),               // Alpha is now surface:7
    cm('surface:3', 'Other', '/w/b'),                  // old Beta id, now a different tab in the same folder
    cm('surface:11', 'Dup', '/w/c'), cm('surface:12', 'Dup', '/w/c'),
    cm('surface:5', 'Delta', '/w/d'),                  // same id still
  ];
  const m = matchRecords([A, B, C, D], panes, { rp: idRp });
  assert.equal(m[0].pane.id, 'surface:7'); assert.equal(m[0].how, 'tab name + cwd');
  assert.equal(m[1].pane, null); assert.match(m[1].reason, /no matching tab/, 'a reused id with another name is not Beta');
  assert.equal(m[2].pane, null); assert.match(m[2].reason, /2 tabs named "Dup".*not guessing/);
  assert.equal(m[3].pane.id, 'surface:5'); assert.equal(m[3].how, 'pane id');
  // fallback: no tab name on the record, cwd + label still works
  const E = R2(ID1, { cwd: '/w/e', label: 'Echo', pane: { connector: 'cmux', id: 'surface:9', label: 'Echo' } });
  const e = matchRecords([E], [cm('surface:20', 'Echo', '/w/e')], { rp: idRp });
  assert.equal(e[0].pane.id, 'surface:20'); assert.equal(e[0].how, 'cwd + label');
});

test('cmux repark end to end (live surfaces from process env): types into the restored plain shell only; running claude and collisions skipped', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'snz-cx-'));
  const sessionFile = path.join(home, 'session.json');
  const S = (n) => `0000000${n}-0000-4000-8000-00000000000${n}`;
  fs.writeFileSync(sessionFile, JSON.stringify({ windows: [{ tabManager: { workspaces: [{ panels: [
    { id: S(7), ttyName: 'ttys999', customTitle: '💤 Alpha', directory: '/w/a' },
  ] }] } }] }));
  const env = { AGENT_SNOOZE_HOME: home, AGENT_SNOOZE_CMUX: '/fake/cmux', AGENT_SNOOZE_CMUX_SESSION_FILE: sessionFile, PATH: '' };
  const rec = (id, name, cwd, surf, tty) => writeParked(R2(id, { cwd, tabName: name, label: name, tty: `/dev/${tty}`, method: 'cmux', pane: { connector: 'cmux', id: surf, label: name, shellPid: 5 } }), env);
  const A = rec(ID1, 'Alpha', '/w/a', S(2), 'ttys010');
  const B = rec(ID2, 'Beta', '/w/b', S(3), 'ttys011');
  const C = rec('99999999-0000-0000-0000-000000000000', 'Dup', '/w/c', S(4), 'ttys012');
  const tree = { windows: [{ workspaces: [{ panes: [{ surfaces: [
    { ref: 'surface:7', id: S(7), title: '💤 Alpha', type: 'terminal', directory: '/w/a' },
    { ref: 'surface:8', id: S(8), title: 'Beta', type: 'terminal', directory: '/w/b' },
    { ref: 'surface:9', id: S(9), title: 'Dup', customTitle: 'Dup', type: 'terminal', directory: '/w/c' },
    { ref: 'surface:10', id: 'A0000000-0000-4000-8000-000000000010', title: 'Dup', customTitle: 'Dup', type: 'terminal', directory: '/w/c' },
  ] }] }] }] };
  const procs = [
    { pid: 900, tty: 'ttys070', stat: 'Ss+', comm: '-zsh', surf: S(7) },
    { pid: 910, tty: 'ttys071', stat: 'Ss', comm: '-zsh', surf: S(8) }, { pid: 911, tty: 'ttys071', stat: 'S+', comm: 'claude', surf: S(8) },
    { pid: 920, tty: 'ttys072', stat: 'Ss+', comm: '-zsh', surf: S(9) },
    { pid: 930, tty: 'ttys073', stat: 'Ss+', comm: '-zsh', surf: 'A0000000-0000-4000-8000-000000000010' },
  ];
  const w = cmuxWorld(procs, { tree });
  const sent = w.cmuxCalls;
  const panes = cmux.listPanes({ run: w.run, env });
  assert.deepEqual(panes.map((p) => [p.ref, p.tty, p.cwd, p.tabName ?? null, p.shellPid]), [
    ['surface:7', '/dev/ttys070', '/w/a', '💤 Alpha', 900], ['surface:8', '/dev/ttys071', '/w/b', null, 910],
    ['surface:9', '/dev/ttys072', '/w/c', 'Dup', 920], ['surface:10', '/dev/ttys073', '/w/c', 'Dup', 930]]);
  // Beta's tab name for matching falls back to its label
  const log = [];
  const go = (apply) => reparkRun({ records: [A, B, C], panes, procs: new Map(), env, run: w.run, log: (l) => log.push(l), apply, boot: 0, gate: { stableMs: 0, sleep: () => {} } });
  sent.length = 0;
  go(false);
  assert.equal(sent.length, 0, 'dry run types nothing');
  assert.ok(log.some((l) => l.includes(`WOULD-REPARK claude 11111111 "Alpha" [cmux ${S(7)} "💤 Alpha"] matched by tab name + cwd`)), log.join('\n'));
  assert.ok(log.some((l) => /SKIP claude 66666666 .*not at a plain shell/.test(l)), 'Beta: claude still running in the tab');
  assert.ok(log.some((l) => /SKIP claude 99999999 .*2 tabs named "Dup"/.test(l)));
  go(true);
  const typedTo = sent.filter((a) => a[0] === 'send').map((a) => a[a.indexOf('--surface') + 1]);
  assert.deepEqual(typedTo, [S(7)], 'typed only into the restored plain shell');
  const line = sent.find((a) => a[0] === 'send').at(-1);
  assert.match(line, /is asleep/); assert.match(line, /rename-tab --surface "\$CMUX_SURFACE_ID" '💤 Alpha'/);
  assert.ok(sent.some((a) => a[0] === 'send-key' && a.includes(S(7)) && a.includes('enter')));
  const after = findParked(ID1, env);
  assert.equal(after.pane.id, S(7)); assert.equal(after.tty, '/dev/ttys070'); assert.equal(after.pane.shellPid, 900);
  assert.equal(findParked(ID2, env).pane.id, S(3), 'skipped records untouched');
  // typing right after: refused if claude appears in the restored tab
  procs.push({ pid: 950, tty: 'ttys070', stat: 'S+', comm: 'claude', surf: S(7) }); procs[0].stat = 'Ss';
  sent.length = 0;
  reparkRun({ records: [findParked(ID1, env)], panes, procs: new Map(), env, run: w.run, log: (l) => log.push(l), apply: true, force: true, boot: 0, gate: { stableMs: 0, sleep: () => {} } });
  assert.equal(sent.length, 0, 'never types into a tab running claude');
  fs.rmSync(home, { recursive: true });
});

// ---------- 0.3.4: plain `wake` trusts a tty only after the last boot and in the same terminal; else pick-list ----------
import { ttyTrusted, parseBoottime, recordSurface } from '../src/state.js';
import { pickRecord, pickList, idleNow } from '../src/wake.js';

const SURF_A = 'AAAAAAAA-1111-2222-3333-444444444444';
const SURF_B = 'BBBBBBBB-1111-2222-3333-444444444444';

test('parseBoottime: sysctl kern.boottime -> ms; garbage -> null', () => {
  assert.equal(parseBoottime('{ sec = 1765263000, usec = 500000 } Tue Dec  9 07:50:00 2026'), 1765263000500);
  assert.equal(parseBoottime(''), null);
  assert.equal(parseBoottime('nope'), null);
});

test('ttyTrusted: same tty + parked after boot + same terminal; cmux restart (new surface id, reused tty) is refused', () => {
  const parked = Date.parse('2026-11-20T11:46:35.445Z');
  const before = parked - 60_000, after = parked + 60_000;
  const plain = upgradeRecord(V1('ttys050', ID1, { pane: null }));
  assert.equal(ttyTrusted(plain, { tty: '/dev/ttys050', env: {}, boot: before }).ok, true);
  assert.equal(ttyTrusted(plain, { tty: '/dev/ttys051', env: {}, boot: before }).ok, false);
  assert.match(ttyTrusted(plain, { tty: '/dev/ttys050', env: {}, boot: after }).why, /before the last restart/);
  // parked outside cmux, woken inside a cmux tab on the same (reused) tty: refused
  assert.equal(ttyTrusted(plain, { tty: 'ttys050', env: { CMUX_SURFACE_ID: SURF_A }, boot: before }).ok, false);
  // cmux record: same surface ok (case-insensitive), another surface (cmux restarted) refused, outside cmux refused
  const cm = upgradeRecord(V1('ttys050', ID1, { pane: { connector: 'cmux', id: SURF_A }, surface: SURF_A }));
  assert.equal(recordSurface(cm), SURF_A);
  assert.equal(ttyTrusted(cm, { tty: 'ttys050', env: { CMUX_SURFACE_ID: SURF_A.toLowerCase() }, boot: before }).ok, true);
  assert.match(ttyTrusted(cm, { tty: 'ttys050', env: { CMUX_SURFACE_ID: SURF_B }, boot: before }).why, /another cmux tab/);
  assert.equal(ttyTrusted(cm, { tty: 'ttys050', env: {}, boot: before }).ok, false);
  // cmux record without a pane (tab not verified) still carries its surface from the session's env
  const tty0 = upgradeRecord(V1('ttys050', ID1, { pane: null, surface: SURF_A }));
  assert.equal(ttyTrusted(tty0, { tty: 'ttys050', env: { CMUX_SURFACE_ID: SURF_B }, boot: before }).ok, false);
  // tmux: another pane refused
  const tm = upgradeRecord(V1('ttys050', ID1, { pane: { connector: 'tmux', id: '%3' } }));
  assert.equal(ttyTrusted(tm, { tty: 'ttys050', env: { TMUX_PANE: '%3' }, boot: before }).ok, true);
  assert.equal(ttyTrusted(tm, { tty: 'ttys050', env: { TMUX_PANE: '%4' }, boot: before }).ok, false);
});

test('pickList / pickRecord: numbered list (agent, name, folder, idle days); not interactive -> list printed, null', async () => {
  const now = Date.parse('2026-11-25T11:46:35.445Z'); // 5 days after parkedAt
  const recs = [upgradeRecord(V1('ttys003', ID1, { label: 'alpha', cwd: '/home/u/proj' })), upgradeRecord(V1('ttys004', ID2, { label: 'be\u001bta' }))];
  assert.equal(idleNow(recs[0], now), 10); // 5 idle when parked + 5 asleep
  const text = pickList(recs, { now, home: '/home/u' });
  assert.match(text, /^ {2}1\) claude {2}"alpha" {2}~\/proj {2}idle 10d {2}\(11111111\)$/m);
  assert.match(text, /^ {2}2\) claude {2}"be ta"/m); // control chars stripped
  let out = '';
  const output = { write: (s) => { out += s; return true; } };
  const got = await pickRecord(recs, { output, interactive: false, now });
  assert.equal(got, null);
  assert.match(out, /Sleeping sessions:/);
  assert.match(out, /1\) claude/);
  assert.match(out, /wake --session/);
});

test('wake without --session: untrusted tty -> pick-list, non-interactive exits 1 and keeps every record; a pick resumes it', async () => {
  const { wake } = await import('../src/wake.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'snz-pk-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'snz-cwd-'));
  // parked in cmux surface A on ttys050; now we are in surface B on the same (reused) tty, as after a cmux restart
  const env = { AGENT_SNOOZE_HOME: home, CMUX_SURFACE_ID: SURF_B };
  writeParked(V1('ttys050', ID1, { cwd, resume: { argv: ['claude', '--resume', ID1], cwd }, pane: { connector: 'cmux', id: SURF_A }, surface: SURF_A }), env);
  writeParked(V1('ttys060', ID2, { pane: null }), env);
  const boot = Date.parse('2026-11-20T00:00:00Z');
  const out = [];
  const orig = process.stdout.write.bind(process.stdout), origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = (c) => { out.push(String(c)); return true; };
  process.stderr.write = (c) => { out.push(String(c)); return true; };
  let code, code2, code3, seen;
  try {
    code = await wake({ tty: '/dev/ttys050', emit: true, now: true, env, boot, log: () => {},
      pick: (recs, o) => pickRecord(recs, { ...o, interactive: false }) });
    assert.equal(listParked(env).length, 2); // nothing woken, nothing removed
    code2 = await wake({ tty: '/dev/ttys050', emit: true, env, boot, log: () => {},
      pick: async (recs) => { seen = recs.map((r) => r.sessionId); return recs.find((r) => r.sessionId === ID1); } });
    // the right surface + tty + after boot: trusted without a list
    writeParked(V1('ttys060', ID2, { pane: null, surface: SURF_B, cwd, resume: { argv: ['claude', '--resume', ID2], cwd } }), env);
    code3 = await wake({ tty: '/dev/ttys060', emit: true, now: true, env, boot, log: () => {}, pick: () => { throw new Error('no list expected'); } });
  } finally { process.stdout.write = orig; process.stderr.write = origErr; }
  const all = out.join('');
  assert.equal(code, 1);
  assert.match(all, /Sleeping sessions:/);
  assert.equal(code2, 0);
  assert.deepEqual(seen, [ID1, ID2]);
  assert.ok(all.includes(`'claude' '--resume' '${ID1}'`));
  assert.equal(code3, 0);
  assert.ok(all.includes(`'claude' '--resume' '${ID2}'`));
  assert.equal(listParked(env).length, 0);
  fs.rmSync(home, { recursive: true }); fs.rmSync(cwd, { recursive: true });
});

test('wake without --session and nothing parked: says so, exit 1, no list', async () => {
  const { wake } = await import('../src/wake.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'snz-pk-'));
  const out = [];
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = (c) => { out.push(String(c)); return true; };
  let code;
  try { code = await wake({ tty: '/dev/ttys050', env: { AGENT_SNOOZE_HOME: home }, log: () => {}, pick: () => { throw new Error('no list'); } }); }
  finally { process.stdout.write = orig; }
  assert.equal(code, 1);
  assert.match(out.join(''), /Nothing is snoozed/);
  fs.rmSync(home, { recursive: true });
});

// ---------- 0.4.0 cmux native Agent Hibernation ----------
import { hibernateSupport, parseHibernateResult, HIBERNATE_CODES } from '../src/terminals/cmux.js';
import { cmuxPlan, HIBERNATE_METHOD } from '../src/park.js';
import { wakeHibernated } from '../src/wake.js';

// A verified cmux tab A on ttys050: tab shell 900, idle claude 73305 carrying surface A. Another real tab B runs claude 68950.
function hibWorld({ hib = NEW_CMUX_HELP, onHib } = {}) {
  const procs = [
    { pid: 900, tty: 'ttys050', stat: 'Ss', comm: '-zsh' }, { pid: 73305, ppid: 900, tty: 'ttys050', stat: 'S+', comm: 'claude', surf: SA },
    { pid: 800, tty: 'ttys041', stat: 'Ss', comm: '-zsh' }, { pid: 68950, ppid: 800, tty: 'ttys041', stat: 'S+', comm: 'claude', surf: SB },
  ];
  let killed = false;
  const w = cmuxWorld(procs, { hib, onHib: (args) => {
    const r = onHib(args);
    if (r.ok && args.includes('hibernate')) { killed = true; procs.splice(procs.findIndex((p) => p.pid === 73305), 1); }
    return r;
  } });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'snz-hib-'));
  const env = { AGENT_SNOOZE_HOME: home, AGENT_SNOOZE_CMUX: '/fake/cmux', AGENT_SNOOZE_CMUX_HIBERNATE: '1', AGENT_SNOOZE_CMUX_SESSION_FILE: path.join(home, 'none'), CMUX_SURFACE_ID: 'EEEEEEEE-0000-4000-8000-000000000009', PATH: '' };
  const pane = { connector: 'cmux', id: SA, tty: '/dev/ttys050', shellPid: 900, label: 'SNZ-HIB', tabName: 'SNZ-HIB' };
  const c = { session: { agent: 'claude', pid: 73305, sessionId: '9f09bdf4-e583-40b8-a6be-0e7bda11233b', tty: '/dev/ttys050', cwd: '/t' }, pane,
    adapter: { resumeCommand: (s) => ({ argv: ['claude', '--resume', s.sessionId], cwd: '/t' }), recheck: () => null }, idle: 4.2, memMb: 300 };
  const logs = [], closes = [], ttyWrites = [];
  const opts = { procs: new Map(), env, log: (l) => logs.push(l), run: w.run, isAlive: (pid) => pid === 73305 ? !killed : true,
    close: (pid) => { closes.push(pid); return { ok: true, ms: 0 }; }, sleep: () => {}, waitMs: 0, stableMs: 0, writeTty: (d) => { ttyWrites.push(d); return true; } };
  return { w, env, home, pane, c, logs, closes, ttyWrites, opts, procs };
}
const hibOk = () => ({ ok: true, stdout: JSON.stringify({ surface_id: SA, hibernated: true }) + '\n', stderr: '' });

test('cmux hibernate support: read from offline --help; old cmux (0.64.13) has none; opt-out env', () => {
  assert.deepEqual(hibernateSupport({ run: cmuxWorld([], { hib: NEW_CMUX_HELP }).run, env: { AGENT_SNOOZE_CMUX: '/c', AGENT_SNOOZE_CMUX_HIBERNATE: '1' } }), { hibernate: ['agent', 'hibernate'], wake: ['agent', 'wake'] });
  assert.equal(hibernateSupport({ run: cmuxWorld([]).run, env: { AGENT_SNOOZE_CMUX: '/c', AGENT_SNOOZE_CMUX_HIBERNATE: '1' } }), null, 'old cmux');
  assert.equal(hibernateSupport({ run: cmuxWorld([], { hib: NEW_CMUX_HELP }).run, env: { AGENT_SNOOZE_CMUX: '/c' } }), null, 'off by default since 0.4.1');
  // only the agent-hibernation form knows hibernate|wake
  const only = cmuxWorld([], { hib: { agent: "Unknown command 'agent'.", hib: NEW_CMUX_HELP.hib } });
  assert.deepEqual(hibernateSupport({ run: only.run, env: { AGENT_SNOOZE_CMUX: '/c', AGENT_SNOOZE_CMUX_HIBERNATE: '1' } }).hibernate, ['agent-hibernation', 'hibernate']);
  assert.equal(hibernateSupport({ run: cmuxWorld([], { hib: NEW_CMUX_HELP }).run, env: { AGENT_SNOOZE_CMUX: '/c', AGENT_SNOOZE_CMUX_HIBERNATE: '1', AGENT_SNOOZE_CMUX_NO_HIBERNATE: '1' } }), null);
});

test('parseHibernateResult: success JSON / plain OK; every refusal code is reported, never success', () => {
  assert.deepEqual(parseHibernateResult(hibOk()), { ok: true });
  assert.deepEqual(parseHibernateResult({ ok: true, stdout: JSON.stringify({ ok: true, result: { hibernated: true } }), stderr: '' }), { ok: true });
  assert.deepEqual(parseHibernateResult({ ok: true, stdout: `OK hibernated ${SA}\n`, stderr: '' }), { ok: true });
  assert.deepEqual(parseHibernateResult({ ok: true, stdout: JSON.stringify({ woke: true }), stderr: '' }, 'wake'), { ok: true });
  assert.equal(parseHibernateResult({ ok: true, stdout: JSON.stringify({ hibernated: false }), stderr: '' }).ok, false);
  assert.equal(parseHibernateResult({ ok: false, stdout: JSON.stringify({ hibernated: true }), stderr: 'x' }).ok, false, 'non-zero exit is never success');
  const r = parseHibernateResult({ ok: false, stdout: '', stderr: 'Error: visible: This agent is on screen. Switch away from it first.\n' });
  assert.equal(r.code, 'visible'); assert.match(r.reason, /on screen/);
  const j = parseHibernateResult({ ok: false, stdout: JSON.stringify({ ok: false, error: { code: 'agent_busy', message: 'This agent is working or waiting for input.' } }), stderr: '' });
  assert.equal(j.code, 'agent_busy'); assert.equal(j.reason, 'agent_busy: This agent is working or waiting for input.');
  assert.equal(parseHibernateResult({ ok: false, stdout: '', stderr: '' }).code, null);
});

test('cmux hibernate --apply: success -> cmux kills it (we never do), record method cmux-hibernate, nothing typed/renamed/cleared', () => {
  const t = hibWorld({ onHib: () => hibOk() });
  assert.deepEqual(cmuxPlan(t.c.session, t.pane, { run: t.w.run, env: t.env }), { mode: 'hibernate' });
  const res = snoozeOne(t.c, t.opts);
  assert.equal(res.ok, true, t.logs.join('\n')); assert.equal(res.method, HIBERNATE_METHOD);
  assert.deepEqual(t.closes, [], 'agent-snooze sent no signal');
  assert.deepEqual(t.w.cmuxCalls, [['agent', 'hibernate', SA, '--json']], 'one cmux call: hibernate the verified surface UUID');
  assert.deepEqual(t.ttyWrites, [], 'no tty message');
  assert.ok(t.logs.some((l) => /^HIBERNATED \(cmux native\) claude pid 73305 /.test(l)), t.logs.join('\n'));
  const rec = findParked('9f09bdf4', t.env);
  assert.equal(rec.method, 'cmux-hibernate'); assert.equal(rec.surface, SA); assert.equal(rec.pane.id, SA); assert.equal(rec.tabName, 'SNZ-HIB');
  assert.equal(publicRecord(rec).method, 'cmux-hibernate');
  fs.rmSync(t.home, { recursive: true });
});

test('cmux hibernate refusal: each reason logged as SKIP, never killed, no record, no fallback', () => {
  const msgs = { visible: 'This agent is on screen. Switch away from it first.', agent_busy: 'This agent is working or waiting for input.',
    unconfirmed_input: 'This agent has typed input it has not received yet.', not_restorable: 'This terminal has no agent that cmux can resume the way it was started.',
    lifecycle_unknown: "cmux can't tell whether this agent is idle, so it was left running.", recently_active: 'This agent was active a moment ago.',
    process_scope_unsafe: 'This terminal is running other work, such as background jobs, that hibernation would stop.', teardown_refused: 'The agent changed.',
    already_hibernated: 'This agent is already hibernated.', not_running: 'This terminal is not running.', teardown_in_progress: 'already being hibernated', surface_not_found: 'No terminal matches that surface.' };
  for (const code of HIBERNATE_CODES.filter((c) => msgs[c])) {
    for (const shape of ['stderr', 'json']) {
      const t = hibWorld({ onHib: () => (shape === 'json'
        ? { ok: false, stdout: JSON.stringify({ ok: false, error: { code, message: msgs[code] } }), stderr: '' }
        : { ok: false, stdout: '', stderr: `Error: ${code}: ${msgs[code]}\n` }) });
      const res = snoozeOne(t.c, t.opts);
      assert.equal(res.ok, false); assert.equal(res.refused, true); assert.equal(res.code, code);
      assert.deepEqual(t.closes, [], `${code}: never killed`);
      assert.deepEqual(t.w.cmuxCalls, [['agent', 'hibernate', SA, '--json']], `${code}: no binding clear, no typing`);
      assert.deepEqual(t.ttyWrites, []);
      const line = t.logs.find((l) => l.startsWith('SKIP: cmux refused hibernate: '));
      assert.ok(line && line.includes(code) && line.includes(msgs[code]), `${code} (${shape}): ${t.logs.join(' | ')}`);
      assert.equal(findParked('9f09bdf4', t.env), null, 'no record');
      fs.rmSync(t.home, { recursive: true });
    }
  }
});

test('cmux hibernate: unverified tab (wrong surface / tab off the list) -> SKIP, no cmux call, never killed', () => {
  const t = hibWorld({ onHib: () => { throw new Error('must not be called'); } });
  for (const pane of [{ ...t.pane, id: SB }, { ...t.pane, tty: '/dev/ttys041' }, null]) {
    t.logs.length = 0;
    const res = snoozeOne({ ...t.c, pane }, t.opts);
    assert.equal(res.ok, false); assert.equal(res.skipped, true);
    assert.ok(t.logs.some((l) => /^SKIP claude pid 73305 .*not killing/.test(l)), t.logs.join('\n'));
  }
  assert.deepEqual(t.closes, []); assert.deepEqual(t.w.cmuxCalls, []); assert.deepEqual(t.ttyWrites, []);
  // outside cmux (connector unavailable, no pane): skip with the "run from a cmux tab" hint
  const { CMUX_SURFACE_ID, ...outside } = t.env;
  const p = cmuxPlan(t.c.session, null, { run: t.w.run, env: outside });
  assert.equal(p.mode, 'skip'); assert.match(p.why, /run agent-snooze from a cmux tab/);
  // tmux started from a cmux tab: the tmux pane keeps the classic path
  assert.equal(cmuxPlan(t.c.session, { connector: 'tmux', id: '%3', tty: '/dev/ttys050' }, { run: t.w.run, env: t.env }), null);
  fs.rmSync(t.home, { recursive: true });
});

test('old cmux without `agent hibernate`: classic fallback (binding cleared, then kill + wait line), even for a hooked shell', () => {
  const t = hibWorld({ hib: null, onHib: () => { throw new Error('no hibernate on old cmux'); } });
  assert.equal(cmuxPlan(t.c.session, t.pane, { run: t.w.run, env: t.env }), null);
  const killW = { ...t.opts, close: (pid) => { t.closes.push(pid); t.procs.splice(t.procs.findIndex((p) => p.pid === 73305), 1); t.procs[0].stat = 'Ss+'; return { ok: true, ms: 0 }; }, isAlive: (pid) => !t.closes.includes(pid) };
  const res = snoozeOne(t.c, killW);
  assert.equal(res.ok, true, t.logs.join('\n')); assert.equal(res.method, 'cmux');
  assert.deepEqual(t.closes, [73305]);
  assert.deepEqual(t.w.cmuxCalls.map((a) => a[0]), ['surface', 'send', 'send-key'], 'clear binding, type, Enter');
  assert.equal(findParked('9f09bdf4', t.env).method, 'cmux');
  fs.rmSync(t.home, { recursive: true });
  // the fix: with the shell hook (method hook) the binding is cleared too
  const h = hibWorld({ hib: null, onHib: () => { throw new Error('x'); } });
  const hooks = path.join(h.home, 'hooks'); fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(path.join(hooks, 'ttys050'), '900 v2\n');
  const procMap = new Map([[900, { pid: 900, ppid: 1, tty: '/dev/ttys050', name: 'zsh' }], [73305, { pid: 73305, ppid: 900, tty: '/dev/ttys050', name: 'claude' }]]);
  const r2 = snoozeOne(h.c, { ...h.opts, procs: procMap, isAlive: (pid) => !h.closes.includes(pid) });
  assert.equal(r2.ok, true, h.logs.join('\n')); assert.equal(r2.method, 'hook');
  assert.deepEqual(h.w.cmuxCalls.map((a) => a.slice(0, 3)), [['surface', 'resume', 'clear']], 'binding cleared for a hooked cmux shell; nothing typed');
  fs.rmSync(h.home, { recursive: true });
});

test('cmux hibernate dry run: CLI line WOULD-HIBERNATE (cmux native) with the tab; nothing called but --help', () => {
  const t = hibWorld({ onHib: () => { throw new Error('dry run must not hibernate'); } });
  assert.deepEqual(cmuxPlan(t.c.session, t.pane, { run: t.w.run, env: t.env }), { mode: 'hibernate' });
  assert.deepEqual(t.w.cmuxCalls, []);
  fs.rmSync(t.home, { recursive: true });
});

test('wake a cmux-hibernated record: asks cmux to wake the surface, clears the record once the session runs; never starts the agent itself', async () => {
  const { wake } = await import('../src/wake.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'snz-hw-'));
  const env = { AGENT_SNOOZE_HOME: home, CMUX_SURFACE_ID: 'EEEEEEEE-0000-4000-8000-000000000009' };
  const rec = { agent: 'claude', sessionId: ID1, cwd: '/t', resume: { argv: ['claude', '--resume', ID1], cwd: '/t' }, label: 'SNZ-HIB', tabName: 'SNZ-HIB',
    surface: SA, pane: { connector: 'cmux', id: SA }, tty: '/dev/ttys050', method: 'cmux-hibernate', parkedAt: new Date().toISOString(), idleDays: 4 };
  const said = [], logs = [];
  const base = { env, say: (m) => said.push(m), log: (l) => logs.push(l), sleep: () => {}, waitMs: 3, stepMs: 1 };
  // success: cmux woke it, the session shows up running
  writeParked(rec, env);
  let calls = [], running = false;
  const conn = { wake: (id) => { calls.push(id); running = true; return { ok: true }; } };
  assert.equal(wakeHibernated(rec, { ...base, conn, isRunning: () => running }), 0);
  assert.deepEqual(calls, [SA]); assert.equal(findParked(ID1, env), null);
  assert.match(said.at(-1), /Woke SNZ-HIB in its cmux tab/);
  // surface gone (cmux restarted): tells the user to open the tab; record kept
  writeParked(rec, env);
  const gone = { wake: () => ({ ok: false, code: 'surface_not_found', reason: 'surface_not_found: No terminal matches that surface.' }) };
  assert.equal(wakeHibernated(rec, { ...base, conn: gone, isRunning: () => false }), 1);
  assert.match(said.at(-1), /Open its tab in cmux/); assert.match(said.at(-1), /resumes it on visit/);
  assert.ok(findParked(ID1, env), 'record kept');
  // outside cmux: no cmux call
  let called = false;
  const { CMUX_SURFACE_ID, ...out } = env;
  assert.equal(wakeHibernated(rec, { ...base, env: out, conn: { wake: () => { called = true; } }, isRunning: () => false }), 1);
  assert.equal(called, false); assert.match(said.at(-1), /resumes it on visit/);
  // through `wake --session`: routed to cmux, never spawns claude; --dismiss only forgets the record
  let routed = null;
  assert.equal(await wake({ session: ID1, env, log: () => {}, hib: (r) => { routed = r.sessionId; return 0; } }), 0);
  assert.equal(routed, ID1);
  assert.equal(await wake({ session: ID1, env, log: () => {}, lazy: true }), 1, 'the shell hook never types for cmux-hibernated records');
  const orig = process.stdout.write.bind(process.stdout); process.stdout.write = () => true;
  try { assert.equal(await wake({ session: ID1, env, dismiss: true, log: () => {} }), 0); } finally { process.stdout.write = orig; }
  assert.equal(findParked(ID1, env), null);
  fs.rmSync(home, { recursive: true });
});

test('repark never types into cmux tabs for cmux-hibernated records', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'snz-hr-'));
  const env = { AGENT_SNOOZE_HOME: home, AGENT_SNOOZE_CMUX: '/fake/cmux', PATH: '' };
  const w = cmuxWorld([{ pid: 900, tty: 'ttys050', stat: 'Ss+', comm: '-zsh' }], { hib: NEW_CMUX_HELP });
  const rec = { agent: 'claude', sessionId: ID1, cwd: '/t', resume: { argv: ['claude'], cwd: '/t' }, label: 'SNZ-HIB', surface: SA,
    pane: { connector: 'cmux', id: SA, label: 'SNZ-HIB' }, method: 'cmux-hibernate', parkedAt: new Date().toISOString() };
  const logs = [];
  const r = reparkRun({ records: [rec], panes: [{ connector: 'cmux', id: SA, tty: '/dev/ttys050', shellPid: 900, label: 'SNZ-HIB', cwd: '/t' }],
    procs: new Map(), env, run: w.run, log: (l) => logs.push(l), apply: true, boot: 0, gate: { stableMs: 0, sleep: () => {} } });
  assert.equal(r.done, 0); assert.deepEqual(w.cmuxCalls, []);
  assert.ok(logs.some((l) => /hibernated by cmux; open its tab/.test(l)), logs.join('\n'));
  fs.rmSync(home, { recursive: true });
});
