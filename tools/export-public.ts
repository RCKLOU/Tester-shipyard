// Builds the public repository: the committed tree at HEAD without the private reference folders, scanned for
// listed names, committed once under a GitHub noreply address. It never pushes.
// Usage: npx tsx tools/export-public.ts --out <dir> --email <noreply address> [--name <name>]
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadForbidden } from './forbidden.js';

// docs/adr records decisions against the private spec and plans and links to them, so it stays private too.
export const EXCLUDE = ['legacy/', 'docs/specs/', 'docs/plans/', 'docs/adr/', 'MIGRATION.md'];
export const NOREPLY_DOMAIN = 'users.noreply.github.com';
const USER_PATH = /[A-Za-z]:[\\/]+Users[\\/]+(?!<|\{|\$)[A-Za-z0-9._-]+/;

export type ExportResult =
  | { ok: true; files: number; commit: string }
  | { ok: false; reason: 'NO_LIST' | 'BAD_EMAIL' | 'DIRTY' | 'OUT_EXISTS' | 'HITS'; hits?: string[] };

// Identity variables override user.email, so they never reach the public commit.
const IDENTITY_VARS = ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL'];

function git(cwd: string, args: string[]): string {
  const env = { ...process.env };
  for (const k of IDENTITY_VARS) delete env[k];
  const r = spawnSync('git', args, { cwd, env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr || r.error?.message}`);
  return r.stdout;
}

function listFiles(dir: string, base = dir): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === '.git' ? [] : listFiles(p, base);
    return [path.relative(base, p).split(path.sep).join('/')];
  });
}

export function exportPublic(o: {
  repo: string;
  out: string;
  name: string;
  email: string;
  forbidden: RegExp | null;
  message?: string;
}): ExportResult {
  if (!o.forbidden) return { ok: false, reason: 'NO_LIST' };
  if (o.email.split('@').at(-1) !== NOREPLY_DOMAIN || !/^[^@\s]+@[^@\s]+$/.test(o.email)) return { ok: false, reason: 'BAD_EMAIL' };
  if (git(o.repo, ['status', '--porcelain']).trim() !== '') return { ok: false, reason: 'DIRTY' };
  if (fs.existsSync(o.out) && fs.readdirSync(o.out).length > 0) return { ok: false, reason: 'OUT_EXISTS' };

  // A clone gives exactly the committed tree at HEAD; its .git is dropped so no history comes along.
  git(path.dirname(path.resolve(o.out)), ['clone', '--quiet', '--no-hardlinks', path.resolve(o.repo), path.resolve(o.out)]);
  fs.rmSync(path.join(o.out, '.git'), { recursive: true, force: true });
  for (const x of EXCLUDE) fs.rmSync(path.join(o.out, x), { recursive: true, force: true });

  const files = listFiles(o.out);
  const hits: string[] = [];
  for (const f of files) {
    if (o.forbidden.test(f) || USER_PATH.test(f)) hits.push(`${f}:0`);
    const buf = fs.readFileSync(path.join(o.out, f));
    if (buf.includes(0)) continue;
    buf
      .toString('utf8')
      .split(/\r?\n/)
      .forEach((line, i) => {
        if (o.forbidden!.test(line) || USER_PATH.test(line)) hits.push(`${f}:${i + 1}`);
      });
  }
  if (hits.length > 0) {
    fs.rmSync(o.out, { recursive: true, force: true });
    return { ok: false, reason: 'HITS', hits };
  }

  const version = JSON.parse(fs.readFileSync(path.join(o.out, 'package.json'), 'utf8')).version;
  git(o.out, ['init', '--quiet', '-b', 'main']);
  git(o.out, ['config', 'user.name', o.name]);
  git(o.out, ['config', 'user.email', o.email]);
  git(o.out, ['add', '-A']);
  // No signing key and no hooks of the maintainer touch the public commit.
  git(o.out, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '--no-verify', '-m', o.message ?? `Initial public release of shipyard-oss ${version}`]);
  const who = git(o.out, ['log', '-1', '--format=%ae|%ce']).trim();
  if (who !== `${o.email}|${o.email}`) throw new Error('the public commit does not carry the noreply address; delete the output folder');
  return { ok: true, files: files.length, commit: git(o.out, ['rev-parse', 'HEAD']).trim() };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { values } = parseArgs({ options: { out: { type: 'string' }, email: { type: 'string' }, name: { type: 'string' } } });
  if (!values.out || !values.email) {
    process.stderr.write('usage: npx tsx tools/export-public.ts --out <dir> --email <noreply address> [--name <name>]\n');
    process.exit(1);
  }
  const r = exportPublic({ repo: process.cwd(), out: values.out, email: values.email, name: values.name ?? 'chiyuan-Lo', forbidden: loadForbidden() });
  process.stdout.write(JSON.stringify(r, null, 2) + '\n');
  process.exit(r.ok ? 0 : 3);
}
