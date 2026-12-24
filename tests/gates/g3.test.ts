import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { runMain } from '../../src/cli.js';
import { recordConfirmation, saveGate } from '../../src/core/gates.js';
import { sha256File } from '../../src/core/hash.js';
import { loadRun, saveTask } from '../../src/core/run.js';
import { browserRun, fakeResults } from '../helpers/browser.js';
import { json, tmp } from '../helpers/project.js';
import { makeRepo } from '../helpers/repo.js';

let home: string;
let work: string;
const saved = process.env.SHIPYARD_HOME;

beforeEach(() => {
  home = tmp('shipyard-g3-home-');
  work = tmp('shipyard-g3-work-');
  process.env.SHIPYARD_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const sy = async (...args: string[]) => json((await runMain(args)).stdout);
const readJ = (p: string) => JSON.parse(fs.readFileSync(p, 'utf8'));
const gate = (id: string) => sy('gate', '--run-id', id, '--gate', 'G3');
const reasons = (r: { reasons?: string[] }): string => (r.reasons ?? []).join('\n');

const suite = (tests: number, failures = 0, errors = 0): string =>
  `<testsuites><testsuite name="a" tests="${tests}" failures="${failures}" errors="${errors}" skipped="0">` +
  Array.from({ length: tests }, (_, i) => `<testcase name="t${i}"/>`).join('') +
  '</testsuite></testsuites>';

/** A test command in the clone: writes `reports/junit.xml` (when `xml` is not null) and exits with `exit`. */
function generator(xml: string | null, exit = 0): string {
  return [
    "const fs = require('fs');",
    "fs.mkdirSync('reports', { recursive: true });",
    xml === null ? '' : `fs.writeFileSync('reports/junit.xml', ${JSON.stringify(xml)});`,
    "fs.writeFileSync('runid.txt', process.env.SHIPYARD_RUN_ID || '');",
    `process.exit(${exit});`,
  ].join('\n');
}

interface Setup {
  xml?: string | null;
  exit?: number;
  site?: boolean;
  risk?: string;
  mode?: 'test' | 'prepare';
  locale?: 'en' | 'zh-TW';
  /** Skip testing-env.json, G2 or the run-tests call. */
  skip?: ('env' | 'g2' | 'tests')[];
}

/** A run with a real clone, a confirmed plan at the clone's commit, G2 PASS, testing-env.json and (by default) one test run. */
async function setup(o: Setup = {}): Promise<{ id: string; dir: string; sha: string }> {
  const { id, dir } = await browserRun(home, work, ['C1', 'C2']);
  const config = { commands: { test: 'node gen.js', test_report: 'reports/junit.xml', start_site: o.site ? 'node serve.js' : null } };
  const { sha } = makeRepo(path.join(dir, 'source'), {
    'shipyard.config.json': JSON.stringify(config),
    'gen.js': generator(o.xml === undefined ? suite(3) : o.xml, o.exit ?? 0),
  });
  const run = loadRun(id);
  run.task.target_sha = sha;
  run.task.delivery_scope = { prs: ['PR101', 'PR102'], unmapped_commits: 0, files: 1, commit_range: 'a..b' };
  run.task.mode = o.mode ?? 'prepare';
  if (o.risk) run.task.risk = o.risk;
  if (o.locale) run.task.locale = o.locale;
  saveTask(run);
  // The plan confirmation is bound to the run fingerprint, which holds the target commit.
  recordConfirmation(loadRun(id), 'test-plan', ['testing/smoke-cases.json', 'delivery/02_smoke-steps.md'], 'owner', { case_ids: ['C1', 'C2'] });
  const skip = o.skip ?? [];
  if (!skip.includes('env')) fs.writeFileSync(path.join(dir, 'testing', 'testing-env.json'), JSON.stringify({ environment: 'local' }));
  if (!skip.includes('g2')) saveGate(loadRun(id), 'G2', 'PASS');
  if (!skip.includes('tests')) await sy('run-tests', '--run-id', id);
  return { id, dir, sha };
}

async function browser(id: string, dir: string, session: string, o: { headed?: boolean; visible?: boolean; failed?: number } = {}): Promise<void> {
  fakeResults(dir, session, { headed: o.headed ?? true, failed: o.failed ?? 0, caseIds: ['C1', 'C2'] });
  if (o.visible !== false) await sy('confirm-visible', '--run-id', id, '--session', session, '--approved-by', 'viewer');
  await sy('browser-evidence', '--run-id', id, '--session', session);
}

/** Imports one evidence file; `edit` changes the manifest entry first. Returns the stored copy. */
async function importEvidence(id: string, dir: string, edit: (e: Record<string, unknown>) => void = () => undefined): Promise<string> {
  const src = path.join(work, 'ext');
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, 'db.json'), '{"ok":true}');
  const entry: Record<string, unknown> = {
    id: 'db-truth',
    path: 'db.json',
    sha256: sha256File(path.join(src, 'db.json')),
    commit: '',
    generated_at: new Date().toISOString(),
    maxAgeHours: 72,
  };
  edit(entry);
  fs.writeFileSync(path.join(src, 'manifest.json'), JSON.stringify({ evidence: [entry] }));
  expect((await sy('import-evidence', '--run-id', id, '--path', path.join(src, 'manifest.json'))).status).toBe('DONE');
  return path.join(dir, 'evidence', 'external', 'db-truth', 'db.json');
}

// ---------------------------------------------------------------- run-tests

test('run-tests runs commands.test with SHIPYARD_RUN_ID and records the JUnit totals', async () => {
  const { id, dir, sha } = await setup({ xml: suite(3, 1, 1) });
  const rec = readJ(path.join(dir, 'testing', 'test-run.json'));
  expect(rec).toMatchObject({ exit_code: 0, report_path: 'source/reports/junit.xml', tests: 3, failures: 1, errors: 1, skipped: 0, target_sha: sha });
  expect(rec.report_sha256).toBe(sha256File(path.join(dir, 'source', 'reports', 'junit.xml')));
  expect(fs.readFileSync(path.join(dir, 'source', 'runid.txt'), 'utf8')).toBe(id);
});

test('run-tests sums every testsuite', async () => {
  const xml = '<testsuites><testsuite tests="2" failures="0"><testcase/><testcase/></testsuite><testsuite tests="3" failures="1" skipped="1"/></testsuites>';
  const { dir } = await setup({ xml });
  expect(readJ(path.join(dir, 'testing', 'test-run.json'))).toMatchObject({ tests: 5, failures: 1, skipped: 1 });
});

// ---------------------------------------------------------------- G3 order and codes

test('T06a G3 blocks with NO_TEST_RUN when run-tests never ran', async () => {
  const { id } = await setup({ skip: ['tests'] });
  const r = await gate(id);
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('NO_TEST_RUN');
});

test('TESTING_ENV_MISSING stops at once', async () => {
  const { id } = await setup({ skip: ['env', 'g2'] });
  const r = await gate(id);
  expect(r.status).toBe('BLOCKED');
  expect(r.reasons).toEqual([expect.stringContaining('TESTING_ENV_MISSING')]);
});

test('G2 not valid is reported as G2: <reason>', async () => {
  const { id } = await setup({ skip: ['g2'] });
  expect(reasons(await gate(id))).toContain('G2: G2 missing');
});

test('DEPTH_INSUFFICIENT: high risk needs full depth', async () => {
  const { id } = await setup({ risk: 'high' });
  expect(reasons(await gate(id))).toContain('DEPTH_INSUFFICIENT');
});

test('T06f TEST_RUN_WRONG_COMMIT when the tests ran at another commit', async () => {
  const { id, dir } = await setup();
  const f = path.join(dir, 'testing', 'test-run.json');
  fs.writeFileSync(f, JSON.stringify({ ...readJ(f), target_sha: 'b'.repeat(40) }));
  expect(reasons(await gate(id))).toContain('TEST_RUN_WRONG_COMMIT');
});

test('T06e TEST_COMMAND_FAILED when the test command exits non-zero', async () => {
  const { id } = await setup({ exit: 1 });
  const r = await gate(id);
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('TEST_COMMAND_FAILED');
});

test('TEST_REPORT_MISSING when no JUnit report is written', async () => {
  const { id } = await setup({ xml: null });
  expect(reasons(await gate(id))).toContain('TEST_REPORT_MISSING');
});

test('TEST_REPORT_TAMPERED when the report changes after run-tests', async () => {
  const { id, dir } = await setup();
  fs.appendFileSync(path.join(dir, 'source', 'reports', 'junit.xml'), '\n<!-- edited -->');
  expect(reasons(await gate(id))).toContain('TEST_REPORT_TAMPERED');
});

test('TEST_REPORT_EMPTY when the report holds 0 testcases', async () => {
  const { id } = await setup({ xml: suite(0) });
  expect(reasons(await gate(id))).toContain('TEST_REPORT_EMPTY');
});

test('TEST_FAILURES counts failures and errors', async () => {
  const { id } = await setup({ xml: suite(4, 0, 1) });
  expect(reasons(await gate(id))).toContain('TEST_FAILURES');
});

// ---------------------------------------------------------------- pass, plan, report

test('T06g a library project (no start_site) with a passing report passes without browser evidence', async () => {
  const { id } = await setup({ mode: 'test' });
  const r = await gate(id);
  expect(r).toMatchObject({ command: 'gate', gate: 'G3', status: 'PASS', reasons: [] });
  expect((await sy('status', '--run-id', id)).state).toBe('TEST_PASSED');
  expect(readJ(path.join(home, 'runs', 'demo', id, 'evidence', 'gates', 'G3.json')).status).toBe('PASS');
});

test('T06p6 a plan changed after confirmation invalidates G3; T06p7 restoring it makes G3 pass again', async () => {
  const { id, dir } = await setup();
  const steps = path.join(dir, 'delivery', '02_smoke-steps.md');
  const original = fs.readFileSync(steps);
  fs.writeFileSync(steps, 'changed\n');
  const r = await gate(id);
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('TEST_PLAN_NOT_CONFIRMED');
  fs.writeFileSync(steps, original);
  expect((await gate(id)).status).toBe('PASS');
});

test('T06s a passing G3 writes the judged report into the run delivery folder, never into the clone', async () => {
  const { id, dir } = await setup();
  const r = await gate(id);
  expect(r.status).toBe('PASS');
  const doc = fs.readFileSync(path.join(dir, 'delivery', '03_test-report.md'), 'utf8');
  expect(doc).toContain('Tests: 3');
  expect(fs.existsSync(path.join(dir, 'source', 'delivery'))).toBe(false);
});

test('document 03 follows the run locale: zh-TW count line, data unchanged', async () => {
  const { id, dir } = await setup({ locale: 'zh-TW' });
  expect((await gate(id)).status).toBe('PASS');
  const doc = fs.readFileSync(path.join(dir, 'delivery', '03_test-report.md'), 'utf8');
  expect(doc).toContain('測試：3');
  expect(doc).not.toContain('Tests: 3');
  expect(doc).toContain('source/reports/junit.xml');
});

test('a G3 block under --lang zh-TW keeps the reason code and reads in Chinese', async () => {
  const blocked = await setup({ skip: ['tests'] });
  const r = await sy('gate', '--run-id', blocked.id, '--gate', 'G3', '--lang', 'zh-TW');
  const line = (r.reasons as string[]).find((x) => x.startsWith('NO_TEST_RUN: ')) ?? '';
  expect(line.slice('NO_TEST_RUN: '.length)).toMatch(/[一-鿿]/);
});

test('a blocked G3 publishes no report and blocks the run', async () => {
  const { id, dir } = await setup({ exit: 1 });
  const r = await gate(id);
  expect(r.status).toBe('BLOCKED');
  expect(fs.existsSync(path.join(dir, 'delivery', '03_test-report.md'))).toBe(false);
  expect((await sy('status', '--run-id', id)).state).toBe('BLOCKED');
});

/** Every copy of the judged test report under SHIPYARD_HOME: the run's delivery folder and the project docs copy. */
const reportCopies = (): string[] =>
  (fs.readdirSync(home, { recursive: true }) as string[]).filter((f) => path.basename(f) === '03_test-report.md');

test('a G3 that blocks after an earlier PASS removes the earlier report and its project docs copy', async () => {
  const { id, dir } = await setup();
  expect((await gate(id)).status).toBe('PASS');
  expect(reportCopies().length).toBe(2);
  fs.writeFileSync(path.join(dir, 'delivery', '02_smoke-steps.md'), 'changed\n');
  const r = await gate(id);
  expect(r.status).toBe('BLOCKED');
  expect(reportCopies()).toEqual([]);
});

test('gate rejects a gate other than G3', async () => {
  const { id } = await setup();
  const r = await sy('gate', '--run-id', id, '--gate', 'G9');
  expect(r.status).toBe('ERROR');
  expect(r.code).toBe('INVALID_ARGUMENT');
});

// ---------------------------------------------------------------- external evidence

test('T06h EVIDENCE_TAMPERED when an imported file changes', async () => {
  const { id, dir } = await setup();
  const stored = await importEvidence(id, dir);
  expect((await gate(id)).status).toBe('PASS');
  fs.writeFileSync(stored, '{"ok":false}');
  expect(reasons(await gate(id))).toContain('EVIDENCE_TAMPERED: db-truth');
});

test('T06i EVIDENCE_HASH_MISSING when the entry has no sha256', async () => {
  const { id, dir } = await setup();
  await importEvidence(id, dir, (e) => delete e.sha256);
  expect(reasons(await gate(id))).toContain('EVIDENCE_HASH_MISSING: db-truth');
});

test('T06j EVIDENCE_EXPIRED when older than maxAgeHours', async () => {
  const { id, dir } = await setup();
  await importEvidence(id, dir, (e) => {
    e.generated_at = new Date(Date.now() - 100 * 3600 * 1000).toISOString();
    e.maxAgeHours = 72;
  });
  expect(reasons(await gate(id))).toContain('EVIDENCE_EXPIRED: db-truth older than 72 h');
});

test('EVIDENCE_UNDATED and EVIDENCE_WRONG_COMMIT', async () => {
  const { id, dir } = await setup();
  await importEvidence(id, dir, (e) => {
    delete e.generated_at;
    e.commit = 'deadbeef';
  });
  const text = reasons(await gate(id));
  expect(text).toContain('EVIDENCE_UNDATED: db-truth');
  expect(text).toContain('EVIDENCE_WRONG_COMMIT: db-truth is bound to deadbeef');
});

// ---------------------------------------------------------------- browser smoke

test('BROWSER_SMOKE_MISSING for a site project with no browser evidence', async () => {
  const { id } = await setup({ site: true });
  const text = reasons(await gate(id));
  expect(text).toContain('BROWSER_SMOKE_MISSING: PR101');
  expect(text).toContain('BROWSER_SMOKE_MISSING: PR102');
});

test('T06b headless browser evidence is BROWSER_SMOKE_INVALID', async () => {
  const { id, dir } = await setup({ site: true });
  await browser(id, dir, 's1', { headed: false });
  expect(reasons(await gate(id))).toContain('BROWSER_SMOKE_INVALID: PR101');
});

test('T06k smoke without a person confirming visibility is BROWSER_SMOKE_INVALID; T06l passes after confirmation', async () => {
  const { id, dir } = await setup({ site: true });
  await browser(id, dir, 's1', { visible: false });
  expect(reasons(await gate(id))).toContain('BROWSER_SMOKE_INVALID: PR101');
  await browser(id, dir, 's1');
  const r = await gate(id);
  expect(r.status).toBe('PASS');
});

test('a newer failing session supersedes an older pass and blocks', async () => {
  const { id, dir } = await setup({ site: true });
  await browser(id, dir, 's1');
  expect((await gate(id)).status).toBe('PASS');
  await browser(id, dir, 's2', { failed: 1 });
  expect(reasons(await gate(id))).toContain('BROWSER_SMOKE_INVALID: PR101');
});

test('require_browser_smoke=false skips browser evidence for a site project', async () => {
  const { id } = await setup({ site: true });
  const pf = path.join(home, 'projects', 'demo', 'project-profile.json');
  const run = loadRun(id);
  const p = readJ(pf);
  p.testing.require_browser_smoke = false;
  fs.writeFileSync(pf, JSON.stringify(p, null, 2));
  run.task.project_profile_sha256 = sha256File(pf);
  saveTask(run);
  // The profile changed, so G2 and the plan confirmation are re-recorded against the new fingerprint.
  recordConfirmation(loadRun(id), 'test-plan', ['testing/smoke-cases.json', 'delivery/02_smoke-steps.md'], 'owner', { case_ids: ['C1', 'C2'] });
  saveGate(loadRun(id), 'G2', 'PASS');
  const r = await gate(id);
  expect(r.status).toBe('PASS');
});
