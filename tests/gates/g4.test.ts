import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { runMain } from '../../src/cli.js';
import { gateValid, recordConfirmation, saveGate } from '../../src/core/gates.js';
import { sha256File } from '../../src/core/hash.js';
import { loadRun, saveTask } from '../../src/core/run.js';
import { setPhaseStatus } from '../../src/core/state.js';
import { fingerprintAt, knowledgeRules } from '../../src/project/knowledge.js';
import { loadRepoConfig } from '../../src/project/profile.js';
import { browserRun, fakeResults } from '../helpers/browser.js';
import { json, tmp, validDraft, writeDraft } from '../helpers/project.js';
import { makeRepo } from '../helpers/repo.js';
import { makeTgz, writeTgz, type TarEntry } from '../helpers/tgz.js';

let home: string;
let work: string;
const saved = process.env.SHIPYARD_HOME;

beforeEach(() => {
  home = tmp('shipyard-g4-home-');
  work = tmp('shipyard-g4-work-');
  process.env.SHIPYARD_HOME = home;
});
afterEach(async () => {
  await Promise.all(stopRuns.splice(0).map((id) => sy('stop-site', '--run-id', id)));
  delete process.env.TEST_TGZ;
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const stopRuns: string[] = [];
const sy = async (...args: string[]) => json((await runMain(args)).stdout);
const readJ = (p: string) => JSON.parse(fs.readFileSync(p, 'utf8'));
const reasons = (r: { reasons?: string[] }): string => (r.reasons ?? []).join('\n');
const gate4 = (id: string) => sy('gate', '--run-id', id, '--gate', 'G4');

const suite = (tests: number): string =>
  `<testsuites><testsuite name="a" tests="${tests}" failures="0" errors="0" skipped="0">` +
  Array.from({ length: tests }, (_, i) => `<testcase name="t${i}"/>`).join('') +
  '</testsuite></testsuites>';

const GEN = [
  "const fs = require('fs');",
  "fs.mkdirSync('reports', { recursive: true });",
  `fs.writeFileSync('reports/junit.xml', ${JSON.stringify(suite(3))});`,
].join('\n');
/** The package command: copies the archive named by TEST_TGZ into the output folder it is given. */
const PACK = "const fs = require('fs'), path = require('path');\nfs.copyFileSync(process.env.TEST_TGZ, path.join(process.argv[2], 'pkg.tgz'));\n";
const GUIDE = 'guide text\n';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);

/** A package that passes verification with the default test config. */
const good = (extra: Record<string, string | Buffer> = {}): Record<string, string | Buffer> => ({
  'package.json': '{"name":"x","version":"1.0.0"}\n',
  'index.js': 'module.exports = 1;\n',
  'assets/logo.png': PNG,
  ...extra,
});

interface Setup {
  site?: boolean;
  mode?: 'package' | 'test';
  /** Merged into the `package` section of shipyard.config.json. */
  pkg?: Record<string, unknown>;
  commands?: Record<string, unknown>;
  /** Skip the G3 PASS the package normally follows. */
  noG3?: boolean;
  /** Test database names registered on the test environment. */
  databases?: string[];
  /** Extra files committed to the run clone. */
  repoFiles?: Record<string, string>;
}

/** This run's own G1, confirmed scope and confirmed analysis (what package and G4 now require, reuse or not). */
function chain(id: string, dir: string, o: { G1?: boolean; scope?: boolean; analysis?: boolean } = {}): void {
  fs.mkdirSync(path.join(dir, 'scope'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'delivery'), { recursive: true });
  if (!fs.existsSync(path.join(dir, 'scope', 'source.json'))) fs.writeFileSync(path.join(dir, 'scope', 'source.json'), '{}');
  fs.writeFileSync(path.join(dir, 'scope', 'change-analysis.json'), '{}');
  fs.writeFileSync(path.join(dir, 'delivery', '01_change-summary.md'), 'summary');
  if (o.G1 !== false) saveGate(loadRun(id), 'G1', 'PASS');
  if (o.scope !== false) recordConfirmation(loadRun(id), 'scope', ['scope/source.json'], 'owner', { scope_hash: loadRun(id).task.scope_hash });
  setPhaseStatus(dir, '02_analyze', 'PASS', 'test');
  if (o.analysis !== false) recordConfirmation(loadRun(id), 'analysis', ['scope/change-analysis.json', 'delivery/01_change-summary.md'], 'owner');
}

/** A run with a real clone, G2 PASS, one passing test run and (unless `noG3`) G3 PASS. */
async function setup(o: Setup = {}): Promise<{ id: string; dir: string; sha: string }> {
  const { id, dir } = await browserRun(home, work, ['C1', 'C2']);
  const config = {
    commands: { test: 'node gen.js', test_report: 'reports/junit.xml', package: 'node pack.js {{out}}', start_site: o.site ? 'node serve.js' : null, ...o.commands },
    package: { required: ['package.json'], forbidden_paths: [], tree_match: [], ...o.pkg },
  };
  const { sha } = makeRepo(path.join(dir, 'source'), {
    'shipyard.config.json': JSON.stringify(config),
    'gen.js': GEN,
    'pack.js': PACK,
    'guides/deploy-guide.md': GUIDE,
    ...o.repoFiles,
  });
  if (o.databases) {
    const pf = path.join(home, 'projects', 'demo', 'project-profile.json');
    const p = readJ(pf);
    p.environments[0].databases = o.databases;
    fs.writeFileSync(pf, JSON.stringify(p, null, 2));
    const r0 = loadRun(id);
    r0.task.project_profile_sha256 = sha256File(pf);
    saveTask(r0);
  }
  const run = loadRun(id);
  run.task.target_sha = sha;
  run.task.baseline_sha = 'b'.repeat(40);
  run.task.delivery_scope = { prs: ['PR101', 'PR102'], unmapped_commits: 0, files: 1, commit_range: 'a..b' };
  run.task.testing_scope = { prs: ['PR101', 'PR102'], unmapped_commits: 0, commit_range: 'a..b' };
  run.task.mode = o.mode ?? 'package';
  saveTask(run);
  recordConfirmation(loadRun(id), 'test-plan', ['testing/smoke-cases.json', 'delivery/02_smoke-steps.md'], 'owner', { case_ids: ['C1', 'C2'] });
  fs.writeFileSync(path.join(dir, 'testing', 'testing-env.json'), JSON.stringify({ environment: 'local' }));
  saveGate(loadRun(id), 'G2', 'PASS');
  chain(id, dir);
  await sy('run-tests', '--run-id', id);
  if (!o.noG3) {
    if (o.site) await smoke(id, dir, 's1', '');
    expect((await sy('gate', '--run-id', id, '--gate', 'G3')).status).toBe('PASS');
  }
  return { id, dir, sha };
}

/** A confirmed visible smoke session; `sha` binds it to a package, '' leaves it a source smoke. */
async function smoke(id: string, dir: string, session: string, sha: string, o: { headed?: boolean; failed?: number } = {}): Promise<void> {
  fakeResults(dir, session, { headed: o.headed ?? true, failed: o.failed ?? 0, caseIds: ['C1', 'C2'], packageSha: sha });
  await sy('confirm-visible', '--run-id', id, '--session', session, '--approved-by', 'viewer');
  await sy('browser-evidence', '--run-id', id, '--session', session, ...(sha === '' ? [] : ['--package']));
}

/** Writes the archive the package command will copy, then runs `package`. */
function build(id: string, files: Record<string, string | Buffer>, prefix = 'package/') {
  process.env.TEST_TGZ = writeTgz(path.join(work, `pkg-${Math.random().toString(36).slice(2, 8)}.tgz`), files, prefix);
  return sy('package', '--run-id', id);
}

async function built(id: string, files: Record<string, string | Buffer>) {
  const r = await build(id, files);
  expect(r.status, JSON.stringify(r)).toBe('PASS');
  return r;
}

const verify = (id: string) => sy('verify-package', '--run-id', id);
const treeOf = (dir: string) => path.join(dir, 'artifacts', 'package-tree');
/** Builds and verifies one package; returns the verify result. */
async function check(files: Record<string, string | Buffer>, o: Setup = {}) {
  const s = await setup(o);
  await built(s.id, files);
  return { ...s, r: await verify(s.id) };
}

// ---------------------------------------------------------------- package

test('package runs commands.package with {{out}}, extracts the .tgz and writes the manifest', async () => {
  const { id, dir, sha } = await setup();
  const r = await built(id, good());
  expect(fs.existsSync(path.join(dir, 'artifacts', 'package', 'pkg.tgz'))).toBe(true);
  expect(fs.readFileSync(path.join(treeOf(dir), 'index.js'), 'utf8')).toBe('module.exports = 1;\n');
  const m = readJ(path.join(dir, 'artifacts', 'package-manifest.json'));
  expect(m).toMatchObject({ target_sha: sha, baseline_sha: 'b'.repeat(40) });
  expect(m.files.map((f: { path: string }) => f.path)).toEqual(['assets/logo.png', 'index.js', 'package.json']);
  expect(m.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  expect(typeof m.created_at).toBe('string');
  expect(r.fingerprint).toBe(m.fingerprint);
  expect((await sy('status', '--run-id', id)).state).toBe('RUNNING');
});

for (const name of ['../escape.txt', '/abs-escape.txt', 'package/../../escape2.txt', 'C:/win-escape.txt']) {
  test(`a hostile archive path (${name}) is an error and nothing is written outside the package folder`, async () => {
    const { id, dir } = await setup();
    process.env.TEST_TGZ = path.join(work, 'evil.tgz');
    fs.writeFileSync(process.env.TEST_TGZ, makeTgz([{ name: 'package/ok.txt', data: 'ok' }, { name, data: 'x' }] as TarEntry[]));
    const r = await sy('package', '--run-id', id);
    expect(r.status).toBe('BLOCKED');
    expect(reasons(r)).toContain('UNSAFE_PATH');
    expect(fs.existsSync(path.join(dir, 'artifacts', 'package-manifest.json'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'artifacts', 'package-tree', 'ok.txt'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'escape.txt'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'artifacts', 'escape.txt'))).toBe(false);
  });
}

test('a symlink entry or a damaged archive is BLOCKED PACKAGE_ARCHIVE_INVALID', async () => {
  const { id } = await setup();
  process.env.TEST_TGZ = path.join(work, 'bad.tgz');
  fs.writeFileSync(process.env.TEST_TGZ, 'not a gzip file');
  const r = await sy('package', '--run-id', id);
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('PACKAGE_ARCHIVE_INVALID');
  fs.writeFileSync(process.env.TEST_TGZ, makeTgz([{ name: 'package/link', type: '2' }]));
  expect(reasons(await sy('package', '--run-id', id))).toContain('PACKAGE_ARCHIVE_INVALID');
});

test('a failing package command is BLOCKED PACKAGE_FAILED', async () => {
  const { id } = await setup({ commands: { package: 'node -e "process.exit(4)"' } });
  const r = await sy('package', '--run-id', id);
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('PACKAGE_FAILED');
  expect(reasons(r)).toContain('exited 4');
});

test('package without commands.package is NEED_USER BUILD_PROFILE_MISSING', async () => {
  const { id } = await setup({ commands: { package: null } });
  const r = await sy('package', '--run-id', id);
  expect(r.status).toBe('NEED_USER');
  expect(reasons(r)).toContain('BUILD_PROFILE_MISSING');
});

test('package is BLOCKED NO_TEST_PASS when G3 never passed', async () => {
  const { id } = await setup({ noG3: true });
  const r = await build(id, good());
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('NO_TEST_PASS: G3 missing');
});

test('a test report left from an earlier PASS does not count when G3 now blocks', async () => {
  const { id, dir } = await setup();
  expect(fs.existsSync(path.join(dir, 'delivery', '03_test-report.md'))).toBe(true);
  fs.writeFileSync(path.join(dir, 'delivery', '02_smoke-steps.md'), 'the plan changed after G3\n');
  const r = await build(id, good());
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('NO_TEST_PASS');
  expect(reasons(r)).toContain('TEST_PLAN_NOT_CONFIRMED');
  expect(fs.existsSync(path.join(dir, 'artifacts', 'package-manifest.json'))).toBe(false);
});

// ---------------------------------------------------------------- verify-package

test('verify-package needs a built package', async () => {
  const { id } = await setup();
  const r = await verify(id);
  expect(r.status).toBe('ERROR');
  expect(r.code).toBe('PACKAGE_MISSING');
});

test('T08a a password in the package blocks as SECRET_LIKE', async () => {
  const secret = ['<add name="cs" connectionString="Server=x;User ID=u;Pass', 'word=Sup3rS3cret;" />'].join('');
  const { r } = await check(good({ 'app.config': secret }));
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('SECRET_LIKE: app.config (conn-string-password)');
  expect(JSON.stringify(r)).not.toContain('Sup3rS3cret');
});

test('T08b a database backup in the package blocks as FORBIDDEN_FILE', async () => {
  const { r } = await check(good({ 'data/db.bak': 'x' }));
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('FORBIDDEN_FILE: data/db.bak');
});

test('FORBIDDEN_FILE covers .pfx .key .pem and .env', async () => {
  const { r } = await check(good({ 'a.pfx': 'x', 'b.key': 'x', 'c.pem': 'x', '.env': 'x' }));
  const text = reasons(r);
  for (const f of ['a.pfx', 'b.key', 'c.pem', '.env']) expect(text).toContain(`FORBIDDEN_FILE: ${f}`);
});

test('T08c a registered test database name in a text file blocks as TEST_DB_REFERENCE', async () => {
  const { r } = await check(good({ 'index.js': 'connect("synth_testdb")\n' }), { databases: ['SYNTH_TESTDB'] });
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('TEST_DB_REFERENCE: index.js mentions a registered test database');
});

test('the word of an environment name in prose does not block when no database is registered', async () => {
  const { r } = await check(good({ 'README.md': 'run it on your local machine; local is fine\n', 'index.js': 'connect("synth_testdb")\n' }));
  expect(r.status, JSON.stringify(r)).toBe('PASS');
});

test('a database name only matches as a whole word', async () => {
  const { r } = await check(good({ 'index.js': 'const x = "SYNTH_TESTDB_2";\n' }), { databases: ['SYNTH_TESTDB'] });
  expect(r.status, JSON.stringify(r)).toBe('PASS');
});

test('T08d an unscannable binary type blocks as UNKNOWN_BINARY', async () => {
  const { r } = await check(good({ 'tool.exe': 'MZ' }));
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('UNKNOWN_BINARY: tool.exe (extension .exe not in package.binary_allow');
});

test('T08e a package folder changed after the build blocks as PACKAGE_HASH_MISMATCH', async () => {
  const { id, dir } = await setup();
  await built(id, good());
  fs.appendFileSync(path.join(treeOf(dir), 'index.js'), '// edited\n');
  const r = await verify(id);
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('PACKAGE_HASH_MISMATCH');
});

test('PACKAGE_WRONG_SHA when the package was built for another commit', async () => {
  const { id, dir } = await setup();
  await built(id, good());
  const f = path.join(dir, 'artifacts', 'package-manifest.json');
  fs.writeFileSync(f, JSON.stringify({ ...readJ(f), target_sha: 'c'.repeat(40) }));
  expect(reasons(await verify(id))).toContain('PACKAGE_WRONG_SHA');
});

test('T08f a required file missing blocks as REQUIRED_MISSING', async () => {
  const { r } = await check({ 'other.txt': 'x' });
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('REQUIRED_MISSING: package.json');
});

test('T08m a password variable in JavaScript is not a secret', async () => {
  const { r } = await check(good({ 'js/app.js': 'function f(e,t){ var password = e.value; return e.password===t.password }' }));
  expect(r.status, JSON.stringify(r)).toBe('PASS');
});

test('T08n a connection string with a password inside JavaScript still blocks', async () => {
  const text = ['var c = "Server=x;User ID=u;Pass', 'word=Sup3rS3cret;";'].join('');
  const { r } = await check(good({ 'js/db.js': text }));
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('conn-string-password');
});

test('T08o a top-level tests folder blocks; a vendor test page is only a notice', async () => {
  const { dir, r } = await check(good({ 'plugin/raphael/dev/test/index.html': 'vendor demo', 'tests/fixture.json': '{}' }));
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('FORBIDDEN_FILE: tests/fixture.json');
  expect(reasons(r)).not.toContain('raphael');
  expect(readJ(path.join(dir, 'evidence', 'package-verify.json')).notices.join(' ')).toContain('VENDOR_TEST_FILE: plugin/raphael/dev/test/index.html');
});

test('T08g a clean package passes and reports its unscanned binaries', async () => {
  const { dir, r } = await check(good());
  expect(r).toMatchObject({ command: 'verify-package', status: 'PASS', unscanned_binaries: 1 });
  expect(readJ(path.join(dir, 'evidence', 'package-verify.json'))).toMatchObject({ status: 'PASS', reasons: [] });
});

test('T17j a path matching package.forbidden_paths blocks as PROTECTED_PATH_IN_PACKAGE', async () => {
  const { r } = await check(good({ 'data/x.xlsx': 'PK' }), { pkg: { forbidden_paths: ['data/*'] } });
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('PROTECTED_PATH_IN_PACKAGE: data/x.xlsx (matches data/*)');
});

test('T17k a protected file at the package root blocks, case-insensitively', async () => {
  const { r } = await check(good({ 'Prod.Config.json': '{}' }), { pkg: { forbidden_paths: ['prod.config.json'] } });
  expect(reasons(r)).toContain('PROTECTED_PATH_IN_PACKAGE: Prod.Config.json');
});

test('T17i a tree-matched folder equal to the target tree passes with a TREE_MATCH notice', async () => {
  const { dir, r } = await check(good({ 'guides/deploy-guide.md': GUIDE }), { pkg: { tree_match: ['guides'] } });
  expect(r.status, JSON.stringify(r)).toBe('PASS');
  expect(readJ(path.join(dir, 'evidence', 'package-verify.json')).notices.join(' ')).toContain('TREE_MATCH: guides equals guides at the target (1 files)');
});

test('T17l a file of the tree-matched folder missing blocks as TREE_MISMATCH', async () => {
  const { r } = await check(good(), { pkg: { tree_match: ['guides'] } });
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('TREE_MISMATCH: guides');
  expect(reasons(r)).toContain('missing guides/deploy-guide.md');
});

test('T17l2 a tree-matched file with the same name but changed content blocks', async () => {
  const { r } = await check(good({ 'guides/deploy-guide.md': 'tampered same name' }), { pkg: { tree_match: ['guides'] } });
  expect(reasons(r)).toContain('content guides/deploy-guide.md');
});

test('T17m changed and extra files in the tree-matched folder block', async () => {
  const { r } = await check(good({ 'guides/deploy-guide.md': 'changed', 'guides/extra.md': 'extra' }), { pkg: { tree_match: ['guides'] } });
  expect(reasons(r)).toContain('TREE_MISMATCH: guides');
  expect(reasons(r)).toContain('extra guides/extra.md');
  expect(reasons(r)).toContain('content guides/deploy-guide.md');
});

test('a line-ending-only difference in a tree-matched file is a notice, not a block', async () => {
  const { dir, r } = await check(good({ 'guides/deploy-guide.md': GUIDE.replace(/\n/g, '\r\n') }), { pkg: { tree_match: ['guides'] } });
  expect(r.status, JSON.stringify(r)).toBe('PASS');
  expect(readJ(path.join(dir, 'evidence', 'package-verify.json')).notices.join(' ')).toContain('EOL_ONLY_DIFFERENCE: guides/deploy-guide.md');
});

// ---------------------------------------------------------------- G4

/** A built and verified package; returns its fingerprint. */
async function verified(o: Setup = {}) {
  const s = await setup(o);
  const b = await built(s.id, good());
  expect((await verify(s.id)).status).toBe('PASS');
  return { ...s, fp: b.fingerprint as string };
}

test('G4 needs a passing verify-package (PACKAGE_NOT_VERIFIED)', async () => {
  const { id } = await setup();
  await built(id, good());
  const r = await gate4(id);
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('PACKAGE_NOT_VERIFIED');
});

test('a library project (no start_site) passes G4 without browser evidence and the run reaches PACKAGE_VERIFIED', async () => {
  const { id, dir } = await verified();
  const r = await gate4(id);
  expect(r).toMatchObject({ command: 'gate', gate: 'G4', status: 'PASS', reasons: [] });
  expect(readJ(path.join(dir, 'evidence', 'gates', 'G4.json')).status).toBe('PASS');
  expect((await sy('status', '--run-id', id)).state).toBe('PACKAGE_VERIFIED');
});

test('T08h G4 needs a smoke bound to the package fingerprint; a source smoke is not enough', async () => {
  const { id } = await verified({ site: true });
  const r = await gate4(id);
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('PACKAGE_SMOKE_MISSING');
});

test('T08h2 a smoke bound to another package does not count', async () => {
  const { id, dir } = await verified({ site: true });
  await smoke(id, dir, 's2', 'f'.repeat(64));
  expect(reasons(await gate4(id))).toContain('PACKAGE_SMOKE_MISSING');
});

test('T08i-k G4 passes with package-bound visible smoke; a diagnostic manifest blocks; restoring it passes', async () => {
  const { id, dir, fp } = await verified({ site: true });
  await smoke(id, dir, 's2', fp);
  expect((await gate4(id)).status).toBe('PASS');
  const f = path.join(dir, 'artifacts', 'package-manifest.json');
  const orig = fs.readFileSync(f, 'utf8');
  fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(orig), diagnostic: true }));
  const r = await gate4(id);
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('PACKAGE_DIAGNOSTIC_ONLY');
  fs.writeFileSync(f, orig);
  expect((await gate4(id)).status).toBe('PASS');
});

test('T08j2 a package smoke that is not headed or not confirmed visible is PACKAGE_SMOKE_INVALID', async () => {
  const { id, dir, fp } = await verified({ site: true });
  await smoke(id, dir, 's2', fp, { headed: false });
  expect(reasons(await gate4(id))).toContain('PACKAGE_SMOKE_INVALID');
});

test('T08k2-k3 a newer failed package smoke blocks G4; a clean session supersedes it and the failure stays as history', async () => {
  const { id, dir, fp } = await verified({ site: true });
  await smoke(id, dir, 's2', fp);
  expect((await gate4(id)).status).toBe('PASS');
  await smoke(id, dir, 's4', fp, { failed: 1 });
  const bad = await gate4(id);
  expect(bad.status).toBe('BLOCKED');
  expect(reasons(bad)).toContain('PACKAGE_SMOKE_INVALID');
  await smoke(id, dir, 's5', fp);
  expect((await gate4(id)).status).toBe('PASS');
  expect(readJ(path.join(dir, 'evidence', 'browser', 's4', 'smoke-PR101.shipyard.json')).failed).toBe(1);
  expect(fs.readFileSync(path.join(dir, 'evidence', 'browser', 'superseded.jsonl'), 'utf8')).toContain('pw-smoke-PR101-s4');
});

test('a re-package after G4 PASS makes G4 no longer valid', async () => {
  const { id, dir } = await verified();
  expect((await gate4(id)).status).toBe('PASS');
  expect(gateValid(loadRun(id), 'G4').valid).toBe(true);
  await built(id, good({ 'extra.js': 'module.exports = 2;\n' }));
  expect(gateValid(loadRun(id), 'G4')).toMatchObject({ valid: false, reason: 'G4 missing' });
  expect(fs.existsSync(path.join(dir, 'evidence', 'gates', 'G4.json'))).toBe(false);
});

test('a package folder changed after G4 PASS makes G4 no longer valid', async () => {
  const { id, dir } = await verified();
  expect((await gate4(id)).status).toBe('PASS');
  fs.appendFileSync(path.join(treeOf(dir), 'index.js'), '// edited after G4\n');
  expect(gateValid(loadRun(id), 'G4')).toMatchObject({ valid: false, reason: expect.stringContaining('PACKAGE_HASH_MISMATCH') });
});

test('G4 blocks with PACKAGE_HASH_MISMATCH when the package folder changes after verification', async () => {
  const { id, dir } = await verified();
  fs.appendFileSync(path.join(treeOf(dir), 'index.js'), '// edited after verify\n');
  const r = await gate4(id);
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('PACKAGE_HASH_MISMATCH');
  expect((await sy('status', '--run-id', id)).state).toBe('BLOCKED');
});

test('G4 reasons follow --lang zh-TW: the code stays, the text is Chinese', async () => {
  const { id, dir } = await verified();
  fs.appendFileSync(path.join(treeOf(dir), 'index.js'), '// edited after verify\n');
  const r = await sy('gate', '--run-id', id, '--gate', 'G4', '--lang', 'zh-TW');
  expect(r.status).toBe('BLOCKED');
  const line = (r.reasons as string[]).find((x) => x.startsWith('PACKAGE_HASH_MISMATCH: '));
  expect(line).toBeDefined();
  expect(line!.slice(line!.indexOf(': ') + 2)).toMatch(/[一-鿿]/);
});

test('G4 blocks with NO_TEST_PASS when G3 stopped being valid after packaging', async () => {
  const { id, dir } = await verified();
  fs.writeFileSync(path.join(dir, 'delivery', '02_smoke-steps.md'), 'changed\n');
  const r = await gate4(id);
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('NO_TEST_PASS');
});

test('G4 in a test-mode run passes without changing the state to PACKAGE_VERIFIED', async () => {
  const { id } = await verified({ mode: 'test' });
  expect((await gate4(id)).status).toBe('PASS');
  expect((await sy('status', '--run-id', id)).state).not.toBe('PACKAGE_VERIFIED');
});

// ---------------------------------------------------------------- test reuse

async function reuseSetup(o: { aTree: string; bTree: string; aPrs?: string[]; kind?: 'pull-request' | 'other' }) {
  const a = await setup({ mode: 'test' });
  const ar = loadRun(a.id);
  ar.task.testing_scope = { prs: o.aPrs ?? ['PR101', 'PR102'], unmapped_commits: 0, commit_range: 'a..b' };
  saveTask(ar);
  fs.mkdirSync(path.join(a.dir, 'scope'), { recursive: true });
  fs.writeFileSync(path.join(a.dir, 'scope', 'source.json'), JSON.stringify({ target_tree: o.aTree, selection: o.kind === 'other' ? null : { kind: 'pull-request', selected_prs: ['PR102'] } }));
  const bId = (await sy('new', '--project-id', 'demo', '--mode', 'package', '--reuse-test-from-run', a.id)).run_id as string;
  const bDir = path.join(home, 'runs', 'demo', bId);
  const { sha } = makeRepo(path.join(bDir, 'source'), {
    'shipyard.config.json': JSON.stringify({ commands: { test: 'node gen.js', package: 'node pack.js {{out}}', start_site: null }, package: { required: ['package.json'] } }),
    'pack.js': PACK,
  });
  const b = loadRun(bId);
  b.task.target_sha = sha;
  b.task.baseline_sha = 'b'.repeat(40);
  b.task.delivery_scope = { prs: ['PR101', 'PR102'], unmapped_commits: 0, files: 1, commit_range: 'a..b' };
  saveTask(b);
  fs.mkdirSync(path.join(bDir, 'scope'), { recursive: true });
  fs.writeFileSync(path.join(bDir, 'scope', 'source.json'), JSON.stringify({ target_tree: o.bTree }));
  chain(bId, bDir);
  return { a, bId, bDir };
}

test('T17r1 a pre-merge test with the same tree and the same PRs counts for the package run', async () => {
  const { bId } = await reuseSetup({ aTree: 't'.repeat(40), bTree: 't'.repeat(40) });
  const r = await build(bId, good());
  expect(r.status, JSON.stringify(r)).toBe('PASS');
});

test('T17r2 a merged tree that differs from the tested tree blocks', async () => {
  const { bId } = await reuseSetup({ aTree: 't'.repeat(40), bTree: '0'.repeat(40) });
  const r = await build(bId, good());
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('NO_TEST_PASS');
  expect(reasons(r)).toContain('merged tree differs');
});

test('T17r3 a delivery with a PR the pre-merge run did not test blocks', async () => {
  const { bId } = await reuseSetup({ aTree: 't'.repeat(40), bTree: 't'.repeat(40), aPrs: ['PR102'] });
  const r = await build(bId, good());
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('tested PR102; this delivery has PR101,PR102');
});

test('a reused run that was not pre-merge must have tested the same SHA', async () => {
  const { bId } = await reuseSetup({ aTree: 't'.repeat(40), bTree: 't'.repeat(40), kind: 'other' });
  expect(reasons(await build(bId, good()))).toContain('reused run tested another SHA');
});

test('reused test evidence older than testing.evidence_max_age_hours is expired', async () => {
  const { a, bId } = await reuseSetup({ aTree: 't'.repeat(40), bTree: 't'.repeat(40) });
  const f = path.join(a.dir, 'evidence', 'gates', 'G3.json');
  fs.writeFileSync(f, JSON.stringify({ ...readJ(f), at: new Date(Date.now() - 100 * 3600 * 1000).toISOString() }));
  expect(reasons(await build(bId, good()))).toContain('reused test evidence expired');
});

test('a reused run whose own G3 is no longer valid blocks as reused run: <reason>', async () => {
  const { a, bId } = await reuseSetup({ aTree: 't'.repeat(40), bTree: 't'.repeat(40) });
  fs.writeFileSync(path.join(a.dir, 'delivery', '02_smoke-steps.md'), 'changed\n');
  expect(reasons(await build(bId, good()))).toContain('reused run: G3 now blocks');
});

// ---------------------------------------------------------------- stage-site

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

const SERVER = [
  "const http = require('http');",
  "http.createServer((q, s) => s.end('staged ' + require('fs').existsSync('index.js'))).listen(Number(process.env.PORT), '127.0.0.1');",
].join('\n');

test('stage-site refuses a package that is not verified', async () => {
  const { id } = await setup({ commands: { stage_start: 'node server.js' } });
  await built(id, good({ 'server.js': SERVER }));
  const r = await sy('stage-site', '--run-id', id, '--port', String(await freePort()));
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('PACKAGE_NOT_VERIFIED');
});

test('stage-site copies the package tree to artifacts/site, starts commands.stage_start there and stop-site ends it', async () => {
  const { id, dir } = await setup({ commands: { stage_start: 'node server.js {{port}}' } });
  stopRuns.push(id);
  await built(id, good({ 'server.js': SERVER }));
  expect((await verify(id)).status).toBe('PASS');
  const port = await freePort();
  const r = await sy('stage-site', '--run-id', id, '--port', String(port));
  expect(r.status, JSON.stringify(r)).toBe('PASS');
  expect(r.url).toBe(`http://localhost:${port}/`);
  expect(fs.existsSync(path.join(dir, 'artifacts', 'site', 'index.js'))).toBe(true);
  expect(fs.existsSync(path.join(treeOf(dir), 'index.js'))).toBe(true);
  expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe('staged true');
  expect(readJ(path.join(dir, 'artifacts', 'site.json')).port).toBe(port);
  expect((await sy('stop-site', '--run-id', id)).stopped).toBe(true);
});

test('stage-site without commands.stage_start is BLOCKED STAGE_START_NOT_CONFIGURED', async () => {
  const { id } = await setup();
  await built(id, good());
  await verify(id);
  const r = await sy('stage-site', '--run-id', id, '--port', String(await freePort()));
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('STAGE_START_NOT_CONFIGURED');
});

test('stage-site refuses a port below 1024', async () => {
  const { id } = await setup({ commands: { stage_start: 'node server.js' } });
  await built(id, good({ 'server.js': SERVER }));
  await verify(id);
  const r = await sy('stage-site', '--run-id', id, '--port', '80');
  expect(r.status).toBe('ERROR');
  expect(r.code).toBe('INVALID_ARGUMENT');
});

// ---------------------------------------------------------------- profile

test('T17q an unknown data class is refused at init', async () => {
  const draft = validDraft(work, { environments: [{ name: 'local', base_url: 'http://localhost:3000', production: false, data_class: 'public' }] });
  const r = await sy('init', '--project-id', 'bad', '--draft', writeDraft(work, draft));
  expect(r.status).not.toBe('DONE');
});

// ---------------------------------------------------------------- final-review fixes

test('I4 package stops a running staged site before it deletes artifacts/site', async () => {
  const { id, dir } = await setup({ commands: { stage_start: 'node server.js {{port}}' } });
  stopRuns.push(id);
  await built(id, good({ 'server.js': SERVER }));
  expect((await verify(id)).status).toBe('PASS');
  const port = await freePort();
  expect((await sy('stage-site', '--run-id', id, '--port', String(port))).status).toBe('PASS');
  const { pid } = readJ(path.join(dir, 'artifacts', 'site.json'));
  const r = await build(id, good({ 'server.js': SERVER }));
  expect(r.status, JSON.stringify(r)).toBe('PASS');
  expect(fs.existsSync(path.join(dir, 'artifacts', 'site.json'))).toBe(false);
  expect(fs.existsSync(path.join(dir, 'artifacts', 'site'))).toBe(false);
  await new Promise((res) => setTimeout(res, 500));
  expect(() => process.kill(pid, 0)).toThrow();
});

test('I4 package refuses with SITE_PROCESS_CHANGED when the recorded site pid is another process; nothing is deleted or killed', async () => {
  const { id, dir } = await setup({ commands: { stage_start: 'node server.js {{port}}' } });
  stopRuns.push(id);
  await built(id, good({ 'server.js': SERVER }));
  await verify(id);
  expect((await sy('stage-site', '--run-id', id, '--port', String(await freePort()))).status).toBe('PASS');
  const f = path.join(dir, 'artifacts', 'site.json');
  const real = readJ(f);
  fs.writeFileSync(f, JSON.stringify({ ...real, started_at_os: 'not-the-start-time' }));
  try {
    const r = await build(id, good({ 'server.js': SERVER }));
    expect(r.status).toBe('BLOCKED');
    expect(reasons(r)).toContain('SITE_PROCESS_CHANGED');
    expect(fs.existsSync(path.join(dir, 'artifacts', 'site', 'index.js'))).toBe(true);
    expect(() => process.kill(real.pid, 0)).not.toThrow();
  } finally {
    fs.writeFileSync(f, JSON.stringify(real));
  }
});

/** A package command that leaves a link to a folder (a junction on Windows) in {{out}}. */
const LINK_PACK = [
  "const fs = require('fs'), path = require('path');",
  'const out = process.argv[2];',
  "fs.writeFileSync(path.join(out, 'package.json'), '{}');",
  "fs.writeFileSync(path.join(out, 'index.js'), 'module.exports = 1;');",
  "fs.mkdirSync(path.join(out, 'real'));",
  "fs.writeFileSync(path.join(out, 'real', 'a.txt'), 'hi');",
  "fs.symlinkSync(path.join(out, 'real'), path.join(out, 'linked'), 'junction');",
].join('\n');

test('I5 a link left in the package folder by the build is BLOCKED PACKAGE_ARCHIVE_INVALID and nothing is delivered', async () => {
  const { id, dir } = await setup({ commands: { package: 'node link-pack.js {{out}}' }, repoFiles: { 'link-pack.js': LINK_PACK } });
  const r = await sy('package', '--run-id', id);
  expect(r.status, JSON.stringify(r)).toBe('BLOCKED');
  expect(reasons(r)).toContain('PACKAGE_ARCHIVE_INVALID: linked is a link');
  expect(fs.existsSync(path.join(dir, 'artifacts', 'package-manifest.json'))).toBe(false);
  expect(fs.existsSync(treeOf(dir))).toBe(false);
});

test('I5 verify-package blocks a link in the package folder as SYMLINK_IN_PACKAGE', async () => {
  const { id, dir } = await setup();
  await built(id, good());
  fs.mkdirSync(path.join(treeOf(dir), 'real'));
  fs.symlinkSync(path.join(treeOf(dir), 'real'), path.join(treeOf(dir), 'linked'), 'junction');
  const v = await verify(id);
  expect(v.status).toBe('BLOCKED');
  expect(reasons(v)).toContain('SYMLINK_IN_PACKAGE: linked');
});

test('I5 a link added to the package folder after verification changes the fingerprint and blocks G4', async () => {
  const { id, dir } = await verified({ mode: 'test' });
  expect((await gate4(id)).status).toBe('PASS');
  fs.mkdirSync(path.join(treeOf(dir), 'real'));
  fs.symlinkSync(path.join(treeOf(dir), 'real'), path.join(treeOf(dir), 'linked'), 'junction');
  const r = await gate4(id);
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('PACKAGE_HASH_MISMATCH');
});

test('I6 with a reused test, package still needs this run G1 (EXCLUDED_PR_IN_RANGE leaves G1 BLOCKED)', async () => {
  const { bId } = await reuseSetup({ aTree: 't'.repeat(40), bTree: 't'.repeat(40) });
  saveGate(loadRun(bId), 'G1', 'BLOCKED', ['EXCLUDED_PR_IN_RANGE: PR105']);
  const r = await build(bId, good());
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('G1_NOT_VALID');
});

test('I6 with a reused test, package needs the confirmed scope and the confirmed analysis', async () => {
  const { bId, bDir } = await reuseSetup({ aTree: 't'.repeat(40), bTree: 't'.repeat(40) });
  fs.rmSync(path.join(bDir, 'approvals', 'scope.json'));
  const noScope = await build(bId, good());
  expect(noScope.status).toBe('BLOCKED');
  expect(reasons(noScope)).toContain('SCOPE_NOT_CONFIRMED');
  chain(bId, bDir);
  fs.rmSync(path.join(bDir, 'approvals', 'analysis.json'));
  const noAnalysis = await build(bId, good());
  expect(noAnalysis.status).toBe('BLOCKED');
  expect(reasons(noAnalysis)).toContain('ANALYSIS_NOT_CONFIRMED');
});

test('I6 G4 for a library project with a reused test blocks while G1 is BLOCKED, even after a package was built earlier', async () => {
  const { bId, bDir } = await reuseSetup({ aTree: 't'.repeat(40), bTree: 't'.repeat(40) });
  await built(bId, good());
  expect((await verify(bId)).status).toBe('PASS');
  expect((await gate4(bId)).status).toBe('PASS');
  saveGate(loadRun(bId), 'G1', 'BLOCKED', ['EXCLUDED_PR_IN_RANGE: PR105']);
  fs.rmSync(path.join(bDir, 'evidence', 'gates', 'G4.json'), { force: true });
  const r = await gate4(bId);
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('G1_NOT_VALID');
});

test('I6 without a reused test, a G1 that turned BLOCKED after G3 blocks package and G4', async () => {
  const { id } = await verified({ mode: 'test' });
  saveGate(loadRun(id), 'G1', 'BLOCKED', ['EXCLUDED_PR_IN_RANGE: PR105']);
  const g = await gate4(id);
  expect(g.status).toBe('BLOCKED');
  expect(reasons(g)).toContain('G1_NOT_VALID');
  expect(reasons(await build(id, good()))).toContain('G1_NOT_VALID');
});

test('I6 a project with a site needs the confirmed test plan to package', async () => {
  const { id, dir } = await setup({ site: true });
  fs.rmSync(path.join(dir, 'approvals', 'test-plan.json'));
  const r = await build(id, good());
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('TEST_PLAN_NOT_CONFIRMED');
});

// ---------------------------------------------------------------- knowledge drift (M2b)

/** Writes the run layer the way acquire would, with the given status and changes. */
function runKnowledge(dir: string, sha: string, status: 'IN_SYNC' | 'DRIFT', changes: { path: string; category: string; change: string }[] = []): void {
  const categories = [...new Set(changes.map((c) => c.category))];
  const src = path.join(dir, 'source');
  const files = fingerprintAt(src, sha, knowledgeRules(loadRepoConfig(src).config));
  fs.writeFileSync(
    path.join(dir, 'scope', 'knowledge.json'),
    JSON.stringify({
      schema_version: '1.0', run_id: path.basename(dir), status, unknown_reason: null, target_sha: sha,
      knowledge_head: 'c'.repeat(40), knowledge_fingerprint: 'f'.repeat(64), files, categories, changes, checked_at: '2026-12-16T00:00:00Z',
    }),
  );
}

test('package on a run without a knowledge check passes with KNOWLEDGE_UNKNOWN', async () => {
  const { id } = await setup();
  const r = await built(id, good());
  expect(r.warnings).toEqual([expect.stringMatching(/^KNOWLEDGE_UNKNOWN: /)]);
});

test('package with build drift stops NEED_USER KNOWLEDGE_DRIFT; knowledge-confirm --run-id lets it package', async () => {
  const { id, dir, sha } = await setup();
  runKnowledge(dir, sha, 'DRIFT', [{ path: 'package.json', category: 'build', change: 'modified' }]);
  const stopped = await build(id, good());
  expect(stopped.status).toBe('NEED_USER');
  expect(stopped.reasons[0]).toMatch(/^KNOWLEDGE_DRIFT: build .*package\.json.*knowledge-confirm --project-id demo --run-id /);
  expect((await sy('knowledge-confirm', '--project-id', 'demo', '--run-id', id, '--approved-by', 'owner')).status).toBe('DONE');
  const r = await built(id, good());
  expect(r.warnings).toBeUndefined();
});

test('package with drift outside build continues with a warning; IN_SYNC has no warning', async () => {
  const { id, dir, sha } = await setup();
  runKnowledge(dir, sha, 'DRIFT', [{ path: '.github/workflows/ci.yml', category: 'ci', change: 'added' }]);
  expect((await built(id, good())).warnings).toEqual([expect.stringMatching(/^KNOWLEDGE_DRIFT: ci /)]);
  runKnowledge(dir, sha, 'IN_SYNC');
  expect((await built(id, good())).warnings).toBeUndefined();
});
test('package treats a knowledge check taken at another commit as UNKNOWN', async () => {
  const { id, dir, sha } = await setup();
  runKnowledge(dir, sha, 'DRIFT', [{ path: 'package.json', category: 'build', change: 'modified' }]);
  const rk = JSON.parse(fs.readFileSync(path.join(dir, 'scope', 'knowledge.json'), 'utf8'));
  fs.writeFileSync(path.join(dir, 'scope', 'knowledge.json'), JSON.stringify({ ...rk, target_sha: 'e'.repeat(40) }));
  expect((await built(id, good())).warnings).toEqual([expect.stringMatching(/^KNOWLEDGE_UNKNOWN: /)]);
});