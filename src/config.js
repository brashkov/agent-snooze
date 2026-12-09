// Paths and defaults. Everything can be overridden by env, so tests never touch real state.
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_DAYS = 3;
export const CLOSE_TIMEOUT_MS = 60_000;
export const SHELL_WAIT_MS = 10_000;
// Before typing into a tab, it must sit at a plain shell, with no agent on its tty, for this long without a break.
// Some terminals (cmux) restart the agent by themselves right after it exits; typing then would become a prompt.
export const TYPE_STABLE_MS = 1_500;
// Busy by CPU. ps %cpu is a decaying average and jumps around (one idle session read 4, 3, 42, 4, 2).
// No idle status from the agent: one ps reading over BUSY_CPU_PERCENT is busy (conservative).
// The agent itself says idle: busy only when CPU stays over SUSTAINED_CPU_PERCENT in every one of
// CPU_SAMPLES fresh samples, CPU_SAMPLE_MS apart.
export const BUSY_CPU_PERCENT = 5;
export const SUSTAINED_CPU_PERCENT = 20;
export const CPU_SAMPLES = 3;
export const CPU_SAMPLE_MS = 1000;
export const SHELLS = ['zsh', 'bash', 'fish', 'sh', 'dash', 'ksh', 'tcsh', 'nu'];

export function stateDir(env = process.env) {
  return env.AGENT_SNOOZE_HOME || path.join(os.homedir(), '.agent-snooze');
}
export const parkedDir = (env) => path.join(stateDir(env), 'parked');
export const hooksDir = (env) => path.join(stateDir(env), 'hooks');
export const logFile = (env) => path.join(stateDir(env), 'agent-snooze.log');
