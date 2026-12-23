import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { protectText } from './redact.js';
import { t } from '../i18n/index.js';
import { fail } from './result.js';

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
  tail: string[];
}

/** Runs an executable with no shell. Never throws; a missing executable is code 127. */
export function runCommand(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): CommandResult {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    encoding: 'utf8',
    shell: false,
    maxBuffer: 64 * 1024 * 1024,
  });
  const stdout = r.stdout ?? '';
  const stderr = protectText(r.error ? String(r.error.message) : (r.stderr ?? '').trim());
  const missing = (r.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
  const tail = protectText(`${stdout}\n${r.stderr ?? ''}`)
    .split(/\r?\n/)
    .filter((l) => l.trim() !== '')
    .slice(-2);
  return { code: missing ? 127 : (r.status ?? 1), stdout, stderr, tail };
}

const WINDOWS = process.platform === 'win32';

/**
 * Quotes one `{{name}}` value so the platform shell passes it on as a single argument.
 * posix: single quotes, each `'` becomes `'\''` (close, escaped quote, reopen).
 * win32: double quotes; a value with `"`, `%`, `!`, `^`, CR, LF or NUL is refused, because cmd.exe offers no quoting that
 * stops those. Trailing backslashes are doubled so they cannot escape the closing quote.
 */
export function shellQuote(value: string, platform: 'win32' | 'posix', name = 'value'): string {
  if (value.includes('\0')) fail('UNSAFE_VAR_VALUE', t('core.unsafeVarValue', { name }));
  if (platform === 'posix') return "'" + value.replace(/'/g, "'\\''") + "'";
  if (/["%!^\r\n]/.test(value)) fail('UNSAFE_VAR_VALUE', t('core.unsafeVarValue', { name }));
  return '"' + value.replace(/\\+$/, '$&$&') + '"';
}

function substitute(cmd: string, vars: Record<string, string>): string {
  const platform = WINDOWS ? 'win32' : 'posix';
  return cmd.replace(/\{\{(\w+)\}\}/g, (whole, name: string) => (Object.hasOwn(vars, name) ? shellQuote(vars[name]!, platform, name) : whole));
}

/** Ends a process and everything it started. Never throws; an already ended process is fine. */
export function killTree(pid: number): void {
  if (WINDOWS) {
    spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true });
    return;
  }
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

export interface ShellOptions {
  cwd: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  /** Output goes here, masked by protectText (a detached command writes straight to it; see `protectLogFile`). */
  logFile?: string;
  /** Values for `{{name}}` in the command, quoted for the platform shell. */
  vars?: Record<string, string>;
  /** Start the command and return at once with its pid; it keeps running after this process ends. */
  detached?: boolean;
}

export interface ShellResult {
  code: number;
  timedOut: boolean;
  tail: string[];
  pid?: number;
}

/** Masks secret-like text in a finished log file in place. */
export function protectLogFile(file: string): void {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const safe = protectText(text);
    if (safe !== text) fs.writeFileSync(file, safe, 'utf8');
  } catch {
    /* no log */
  }
}

/** The last two non-empty lines of a log file, masked. */
export function logTail(file: string): string[] {
  try {
    return protectText(fs.readFileSync(file, 'utf8'))
      .split(/\r?\n/)
      .filter((l) => l.trim() !== '')
      .slice(-2);
  } catch {
    return [];
  }
}

/**
 * Runs a project command line through the platform shell. Never throws for a failing command: the exit code is the result.
 * A timeout ends the whole process tree.
 */
export async function runShell(cmd: string, opts: ShellOptions): Promise<ShellResult> {
  const line = substitute(cmd, opts.vars ?? {});
  const env = { ...process.env, ...opts.env };
  if (opts.logFile) fs.mkdirSync(path.dirname(opts.logFile), { recursive: true });

  if (opts.detached) {
    const fd = fs.openSync(opts.logFile ?? os.devNull, 'a');
    try {
      // Windows: `detached` drops the console, and cmd.exe then loses the redirected handles. A child outlives its parent there anyway.
      const child = spawn(line, { cwd: opts.cwd, env, shell: true, detached: !WINDOWS, windowsHide: true, stdio: ['ignore', fd, fd] });
      child.on('error', () => undefined);
      child.unref();
      return Promise.resolve({ code: 0, timedOut: false, tail: [], pid: child.pid });
    } finally {
      fs.closeSync(fd);
    }
  }

  return new Promise((resolve) => {
    // Own process group on POSIX so the timeout can end the group; Windows uses taskkill /T.
    const child = spawn(line, { cwd: opts.cwd, env, shell: true, detached: !WINDOWS, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const log = opts.logFile ? fs.openSync(opts.logFile, 'a') : null;
    const tail: string[] = [];
    let done = false;
    let closed = false; // a late data event from a surviving grandchild must not touch the closed log
    const pending = { out: '', err: '' };
    const emit = (l: string): void => {
      if (closed) return;
      const safe = protectText(l);
      if (log !== null) fs.writeSync(log, `${safe}\n`);
      if (safe.trim() !== '') {
        tail.push(safe);
        if (tail.length > 2) tail.shift();
      }
    };
    // Whole lines only, so a secret is never split across two chunks.
    const feed = (key: 'out' | 'err') => (chunk: Buffer): void => {
      const parts = (pending[key] + chunk.toString('utf8')).split(/\r?\n/);
      pending[key] = parts.pop() ?? '';
      parts.forEach(emit);
    };
    child.stdout.on('data', feed('out'));
    child.stderr.on('data', feed('err'));

    let timedOut = false;
    const finish = (code: number): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      for (const rest of [pending.out, pending.err]) if (rest !== '') emit(rest);
      closed = true;
      if (log !== null) fs.closeSync(log);
      resolve({ code, timedOut, tail, pid: child.pid });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) killTree(child.pid);
      // A grandchild that survived can hold the pipes open; do not wait for them forever.
      setTimeout(() => finish(1), 2000).unref();
    }, opts.timeoutMs ?? 2 ** 31 - 1);
    child.on('error', () => finish(127));
    child.on('close', (code) => finish(code ?? 1));
  });
}

/**
 * Ends the process tree only when `pid` still has the recorded OS start time (a reused pid is left alone).
 * Returns true when the process was ended or is already gone.
 */
export function killIfSameProcess(pid: number, recordedStart: string): boolean {
  const now = processStart(pid);
  if (now === 'gone') return true;
  if (recordedStart === '' || recordedStart === 'unknown' || recordedStart === 'gone' || now !== recordedStart) return false;
  killTree(pid);
  return true;
}

/**
 * The OS-reported start time of a process, as text that is identical on every call for the same process.
 * 'gone' when no such process exists, 'unknown' when it exists but the time could not be read.
 */
export function processStart(pid: number): string {
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ESRCH') return 'gone';
  }
  const r = WINDOWS
    ? spawnSync('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().ToString('o')`], { encoding: 'utf8', windowsHide: true })
    : spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  const text = (r.stdout ?? '').trim();
  if (r.status === 0 && text !== '') return text;
  if (WINDOWS ? /Cannot find a process/i.test(r.stderr ?? '') : r.status === 1 && text === '') return 'gone';
  return 'unknown';
}
