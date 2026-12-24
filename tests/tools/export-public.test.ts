import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { expect, test } from 'vitest';
import { exportPublic, NOREPLY_DOMAIN } from '../../tools/export-public.js';

// Addresses are assembled at run time so no literal address sits in the source.
const NOREPLY = ['x', NOREPLY_DOMAIN].join('@');
const OTHER = ['x', 'example.com'].join('@');
const WORD = /secretname/i;

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', `user.email=${['t', 't'].join('@')}`, ...args], { cwd, encoding: 'utf8' });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout;
}

/** A source repository with two commits; `files` go into the second one. */
function source(files: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'export-src-'));
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'p', version: '1.2.3' }));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'one');
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export const a = 1;\n');
  for (const [f, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), body);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'two');
  return dir;
}

const outDir = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'export-out-')), 'public');
const opts = (repo: string, out: string, over: Partial<Parameters<typeof exportPublic>[0]> = {}) => ({
  repo,
  out,
  name: 'maintainer',
  email: NOREPLY,
  forbidden: WORD,
  ...over,
});

test('no name list: refused', () => {
  expect(exportPublic(opts(source(), outDir(), { forbidden: null }))).toEqual({ ok: false, reason: 'NO_LIST' });
});

test('an address outside the GitHub noreply domain: refused', () => {
  expect(exportPublic(opts(source(), outDir(), { email: OTHER }))).toEqual({ ok: false, reason: 'BAD_EMAIL' });
});

test('uncommitted changes in the source: refused', () => {
  const repo = source();
  fs.writeFileSync(path.join(repo, 'loose.txt'), 'x');
  expect(exportPublic(opts(repo, outDir()))).toEqual({ ok: false, reason: 'DIRTY' });
});

test('an output folder that is not empty: refused and left as it was', () => {
  const out = outDir();
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, 'keep.txt'), 'mine');
  expect(exportPublic(opts(source(), out))).toEqual({ ok: false, reason: 'OUT_EXISTS' });
  expect(fs.readFileSync(path.join(out, 'keep.txt'), 'utf8')).toBe('mine');
});

test('a listed name in a published file: refused, the line is named and nothing is left behind', () => {
  const out = outDir();
  const r = exportPublic(opts(source({ 'src/x.md': 'made for SecretName\n' }), out));
  expect(r).toEqual({ ok: false, reason: 'HITS', hits: ['src/x.md:1'] });
  expect(fs.existsSync(out)).toBe(false);
});

test('a listed name only in the excluded folders: exported without them', () => {
  const out = outDir();
  const r = exportPublic(opts(source({ 'legacy/old.md': 'SecretName\n', 'docs/plans/p.md': 'SecretName\n', 'MIGRATION.md': 'SecretName\n' }), out));
  expect(r.ok).toBe(true);
  expect(fs.existsSync(path.join(out, 'legacy'))).toBe(false);
  expect(fs.existsSync(path.join(out, 'docs', 'plans'))).toBe(false);
  expect(fs.existsSync(path.join(out, 'MIGRATION.md'))).toBe(false);
  expect(fs.existsSync(path.join(out, 'src', 'a.ts'))).toBe(true);
});

test('docs/adr is left out: the decision records link to the excluded spec and plans', () => {
  const out = outDir();
  expect(exportPublic(opts(source({ 'docs/adr/a.md': 'see docs/specs/x.md\n', 'docs/en/a.md': 'guide\n' }), out)).ok).toBe(true);
  expect(fs.existsSync(path.join(out, 'docs', 'adr'))).toBe(false);
  expect(fs.existsSync(path.join(out, 'docs', 'en', 'a.md'))).toBe(true);
});

test('author and committer stay the noreply address even when git identity variables are set', () => {
  const out = outDir();
  const saved = { ...process.env };
  for (const k of ['GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_EMAIL']) process.env[k] = OTHER;
  process.env.GIT_AUTHOR_NAME = 'someone else';
  try {
    expect(exportPublic(opts(source(), out)).ok).toBe(true);
  } finally {
    for (const k of ['GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_EMAIL', 'GIT_AUTHOR_NAME']) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
  expect(git(out, 'log', '--format=%ae|%ce|%an').trim()).toBe(`${NOREPLY}|${NOREPLY}|maintainer`);
});

test('the export is one commit by the noreply address', () => {
  const out = outDir();
  const r = exportPublic(opts(source(), out));
  expect(r).toMatchObject({ ok: true, files: 2 });
  expect(git(out, 'log', '--format=%ae').trim().split('\n')).toEqual([NOREPLY]);
  expect(git(out, 'log', '--format=%s').trim()).toBe('Initial public release of shipyard-oss 1.2.3');
  expect(git(out, 'status', '--porcelain')).toBe('');
});
