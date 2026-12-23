import { spawnSync } from 'node:child_process';
import { t } from '../i18n/index.js';
import { protectText } from './redact.js';
import { fail } from './result.js';

const NETWORK = new Set(['clone', 'fetch', 'ls-remote', 'pull', 'push']);

/**
 * Builds the argv and env for one git call. Network commands never prompt for credentials:
 * no terminal prompt, no askpass helper, no credential helper.
 */
export function gitInvocation(
  args: string[],
  extraEnv: NodeJS.ProcessEnv = {},
): { args: string[]; env: NodeJS.ProcessEnv } {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extraEnv, GIT_TERMINAL_PROMPT: '0' };
  delete env.GIT_ASKPASS;
  delete env.SSH_ASKPASS;
  // The subcommand is the first argument that is not a `-c <k=v>` pair.
  let i = 0;
  while (args[i] === '-c') i += 2;
  const network = NETWORK.has(args[i] ?? '');
  return {
    args: ['-c', 'core.quotepath=off', ...(network ? ['-c', 'credential.helper=', '-c', 'core.askPass='] : []), ...args],
    env,
  };
}

/** Runs git with `-c core.quotepath=off`. Never throws on a non-zero exit. */
export function git(
  args: string[],
  cwd?: string,
  env?: NodeJS.ProcessEnv,
): { code: number; out: string[]; err: string } {
  const inv = gitInvocation(args, env);
  const r = spawnSync('git', inv.args, { cwd, env: inv.env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const out = (r.stdout ?? '').split(/\r?\n/).filter((l) => l !== '');
  const err = protectText(r.error ? String(r.error.message) : (r.stderr ?? '').trim());
  return { code: r.status ?? 1, out, err };
}

/** Raw stdout bytes of a git call; null on a non-zero exit. For file content, never decoded. */
export function gitBytes(dir: string, args: string[]): Buffer | null {
  const inv = gitInvocation(args);
  const r = spawnSync('git', inv.args, { cwd: dir, env: inv.env, maxBuffer: 256 * 1024 * 1024 });
  if (r.error || r.status !== 0) return null;
  return r.stdout;
}

/** The bytes of `path` as committed at `sha`, exactly as git stores them (no EOL or encoding change). */
export function gitBlob(dir: string, sha: string, path: string): Buffer {
  const bytes = gitBytes(dir, ['cat-file', 'blob', `${sha}:${path}`]);
  if (bytes === null) fail('GIT_BLOB_UNREADABLE', t('deploy.gitBlobFailed', { path }));
  return bytes;
}
