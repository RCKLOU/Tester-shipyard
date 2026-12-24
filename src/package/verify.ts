import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { git } from '../core/git.js';
import { treeFingerprint, type TreeFile } from '../core/hash.js';
import { CODE_EXTENSIONS, findSecrets } from '../core/redact.js';
import type { Run } from '../core/run.js';
import { reason, t } from '../i18n/index.js';
import { readJson } from '../core/store.js';
import { DEFAULT_BINARY_ALLOW, type RepoConfig } from '../project/profile.js';

export const MANIFEST_REL = 'artifacts/package-manifest.json';
export const TREE_REL = 'artifacts/package-tree';
export const VERIFY_REL = 'evidence/package-verify.json';

export interface PackageManifest {
  files: TreeFile[];
  fingerprint: string;
  target_sha: string;
  baseline_sha: string;
  created_at: string;
  /** Set by hand or by a diagnostic build; such a package is never deliverable. */
  diagnostic?: boolean;
}

export interface PackageVerify {
  status: 'PASS' | 'BLOCKED';
  fingerprint: string;
  target_sha: string;
  reasons: string[];
  notices: string[];
  unscanned_binaries: number;
  checked_at: string;
}

const TEXT_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.map', '.json', '.md', '.txt', '.html', '.htm', '.css', '.scss', '.less',
  '.yml', '.yaml', '.xml', '.toml', '.ini', '.cfg', '.conf', '.config', '.properties', '.sh', '.bash', '.ps1', '.cmd', '.bat',
  '.csv', '.tsv', '.sql', '.cs', '.vb', '.py', '.rb', '.java', '.go', '.rs', '.php', '.aspx', '.ascx', '.master', '.asax',
  '.asmx', '.ashx', '.cshtml', '.resx', '.sitemap', '.svc', '.browser', '.skin'
]);
const FORBIDDEN_NAME = /(\.bak|\.pfx|\.pem|\.key|\.env)$/i;
const TOP_LEVEL_TESTS = /^(tests?|automatedtesting)\//i;
const VENDOR_TEST = /\/(tests?|demo|examples?)\//i;
const SAMPLE = 8000;

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** PowerShell `-like` style: `*` any characters (also `/`), `?` one character; case-insensitive and anchored at both ends. */
export function likeMatch(glob: string, p: string): boolean {
  const re = glob.split('').map((c) => (c === '*' ? '.*' : c === '?' ? '.' : escapeRe(c))).join('');
  return new RegExp(`^${re}$`, 'i').test(p);
}

export const packageTreeDir = (run: Run): string => path.join(run.dir, ...TREE_REL.split('/'));

/** Fingerprint of the package folder as it is now. */
export const currentFingerprint = (run: Run): string => treeFingerprint(packageTreeDir(run), []).fingerprint;

const cleanDir = (d: string): string => d.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '');

/** Compares the package files under `dir/` with `git ls-tree -r <target> -- dir/` by name (case-insensitive) and content. */
function treeMatch(run: Run, tree: string[], dir: string, reasons: string[], notices: string[]): void {
  const source = path.join(run.dir, 'source');
  const target = run.task.target_sha ?? '';
  const listed = git(['ls-tree', '-r', '--name-only', target, '--', `${dir}/`], source);
  const repo = new Map(listed.out.map((n) => [n.toLowerCase(), n]));
  const mine = new Map(tree.filter((p) => p.toLowerCase().startsWith(`${dir.toLowerCase()}/`)).map((p) => [p.toLowerCase(), p]));
  const diffs: string[] = [];
  for (const [key, p] of mine) {
    const name = repo.get(key);
    if (name === undefined) {
      diffs.push(t('package.diffExtra', { path: p }));
      continue;
    }
    const blob = spawnSync('git', ['cat-file', 'blob', `${target}:${name}`], { cwd: source, maxBuffer: 256 * 1024 * 1024 });
    const have = fs.readFileSync(path.join(packageTreeDir(run), ...p.split('/')));
    if (blob.status !== 0) {
      diffs.push(t('package.diffContent', { path: p }));
      continue;
    }
    if (Buffer.compare(blob.stdout, have) === 0) continue;
    const lf = (b: Buffer): string => b.toString('latin1').replace(/\r\n/g, '\n');
    if (lf(blob.stdout) === lf(have)) notices.push(`EOL_ONLY_DIFFERENCE: ${p}`);
    else diffs.push(t('package.diffContent', { path: p }));
  }
  for (const [key, name] of repo) if (!mine.has(key)) diffs.push(t('package.diffMissing', { path: name }));
  if (diffs.length > 0) {
    reasons.push(reason('TREE_MISMATCH', 'package.treeMismatch', { dir, count: diffs.length, diffs: diffs.slice(0, 5).join(', ') }));
  } else {
    notices.push(reason('TREE_MATCH', 'package.treeMatch', { dir, count: mine.size }));
  }
}

/** REF3 4.4 for a folder tree: every check runs on the files as they are now, so a change after the build is caught. */
export function verifyPackage(run: Run, config: RepoConfig, manifest: PackageManifest): Omit<PackageVerify, 'checked_at'> {
  const reasons: string[] = [];
  const notices: string[] = [];
  let unscanned = 0;
  const root = packageTreeDir(run);
  const { files, fingerprint } = fs.existsSync(root) ? treeFingerprint(root, []) : { files: [], fingerprint: '' };
  const links = files.filter((f) => f.link).map((f) => f.path);
  const paths = files.filter((f) => !f.link).map((f) => f.path);

  if (fingerprint !== manifest.fingerprint) reasons.push(reason('PACKAGE_HASH_MISMATCH', 'package.hashMismatch'));
  if (manifest.target_sha !== run.task.target_sha) reasons.push(reason('PACKAGE_WRONG_SHA', 'package.wrongSha'));

  for (const l of links) reasons.push(reason('SYMLINK_IN_PACKAGE', 'package.symlink', { path: l }));

  const pkg = config.package;
  const required = pkg?.required ?? [];
  for (const glob of required) if (!paths.some((p) => likeMatch(glob, p))) reasons.push(`REQUIRED_MISSING: ${glob}`);
  const binaryAllow = new Set((pkg?.binary_allow ?? DEFAULT_BINARY_ALLOW).map((e) => e.toLowerCase()));
  const dbNames = run.project.environments.flatMap((e) => e.databases ?? []).filter((n) => n !== '');
  const dbRe = dbNames.length === 0 ? null : new RegExp(`(?<![A-Za-z0-9_])(${dbNames.map(escapeRe).join('|')})(?![A-Za-z0-9_])`, 'i');

  for (const p of paths) {
    for (const pat of pkg?.forbidden_paths ?? []) {
      if (likeMatch(pat, p)) reasons.push(reason('PROTECTED_PATH_IN_PACKAGE', 'package.protectedPath', { path: p, pattern: pat }));
    }
    if (FORBIDDEN_NAME.test(p) || TOP_LEVEL_TESTS.test(p)) {
      reasons.push(`FORBIDDEN_FILE: ${p}`);
      continue;
    }
    if (VENDOR_TEST.test(p)) notices.push(reason('VENDOR_TEST_FILE', 'package.vendorTestFile', { path: p }));

    const bytes = fs.readFileSync(path.join(root, ...p.split('/')));
    const ext = path.extname(p).toLowerCase();
    const isText = TEXT_EXTENSIONS.has(ext) || (ext === '' && !bytes.subarray(0, SAMPLE).includes(0));
    if (isText) {
      const body = bytes.toString('utf8');
      for (const id of findSecrets(body, { code: CODE_EXTENSIONS.includes(ext) })) reasons.push(`SECRET_LIKE: ${p} (${id})`);
      if (dbRe !== null && dbRe.test(body)) reasons.push(reason('TEST_DB_REFERENCE', 'package.testDbReference', { path: p }));
    } else if (binaryAllow.has(ext)) {
      unscanned++;
    } else {
      reasons.push(reason('UNKNOWN_BINARY', 'package.unknownBinary', { path: p, ext: ext === '' ? t('package.noExtension') : ext }));
    }
  }

  for (const raw of pkg?.tree_match ?? []) {
    const dir = cleanDir(raw);
    if (dir !== '') treeMatch(run, paths, dir, reasons, notices);
  }
  return { status: reasons.length === 0 ? 'PASS' : 'BLOCKED', fingerprint, target_sha: run.task.target_sha ?? '', reasons, notices, unscanned_binaries: unscanned };
}

export const readManifest = (run: Run): PackageManifest | null => readJson<PackageManifest>(path.join(run.dir, ...MANIFEST_REL.split('/')));
export const readVerify = (run: Run): PackageVerify | null => readJson<PackageVerify>(path.join(run.dir, ...VERIFY_REL.split('/')));
