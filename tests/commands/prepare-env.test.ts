import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { runMain } from '../../src/cli.js';
import { processStart } from '../../src/core/exec.js';
import { enterLock } from '../../src/core/locks.js';
import { sha256Text } from '../../src/core/hash.js';
import { evaluateG2 } from '../../src/gates/g2.js';
import { beginCall } from '../../src/i18n/index.js';
import { discover, json, validDraft, writeDraft } from '../helpers/project.js';
import { makeOrigin } from '../helpers/repo.js';

let root: string;
let home: string;
let work: string;
const runs: string[] = [];
const holders: net.Server[] = [];
const saved = process.env.SHIPYARD_HOME;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-pe-'));
  home = path.join(root, 'home dir 專案');
  work = path.join(root, 'work dir');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  process.env.SHIPYARD_HOME = home;
});
afterEach(async () => {
  // Every started site is stopped so no node process outlives the test run.
  for (const id of runs.splice(0)) await runMain(['stop-site', '--run-id', id]);
  for (const s of holders.splice(0)) await new Promise((r) => s.close(r));
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const sy = async (...args: string[]) => json((await runMain(args)).stdout);
const readJ = (p: string) => JSON.parse(fs.readFileSync(p, 'utf8'));

/** A port the OS hands out; nothing listens on it afterwards. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

function hold(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(port, '127.0.0.1', () => {
      holders.push(s);
      resolve();
    });
  });
}

const FIXTURE = path.join(import.meta.dirname, '..', 'fixtures', 'site-app');
function fixtureFiles(): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (rel: string): void => {
    for (const e of fs.readdirSync(path.join(FIXTURE, rel), { withFileTypes: true })) {
      const r = rel === '' ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) walk(r);
      else out[r] = fs.readFileSync(path.join(FIXTURE, r), 'utf8');
    }
  };
  walk('');
  return out;
}

const CONFIG_BEFORE = JSON.stringify({ FeatureA: 'SECRETVALUE-a', Old: 'SECRETVALUE-o' });
const CONFIG_AFTER = JSON.stringify({ FeatureA: 'SECRETVALUE-a', FeatureB: 'SECRETVALUE-b' });
const SQL = {
  'migrations/001_add.sql': 'select 1;\n',
  'migrations/002_x_8_post-check.sql': 'select 2;\n',
  'migrations/002_x_9_rollback.sql': 'select 3;\n',
};

interface Opts {
  /** `commands.start_site` set (npm start on the fixture site). */
  site?: boolean;
  /** Extra commands merged into shipyard.config.json. */
  commands?: Record<string, unknown>;
  /** Files PR101 adds on top of the fixture site. */
  files?: Record<string, string>;
  /** Files committed before PR101 (the baseline). */
  before?: Record<string, string>;
  baseUrl?: string;
  confirmAnalysis?: boolean;
  confirmPlan?: boolean;
}

/** A run acquired over PR101, scope- and analysis-confirmed, smoke plan written and confirmed. */
async function ready(o: Opts = {}) {
  const port = await freePort();
  const baseUrl = o.baseUrl ?? `http://localhost:${port}/`;
  const cfg = JSON.stringify({
    commands: { test: 'npm test', install: null, build: null, ...(o.site ? { start_site: 'npm start' } : {}), ...o.commands },
  });
  const { origin } = makeOrigin(work, [
    { pr: 100, style: 'merge', files: { 'README.md': 'x\n', ...o.before } },
    { pr: 101, style: 'merge', files: { ...fixtureFiles(), 'shipyard.config.json': cfg, ...o.files } },
  ]);
  await discover('demo', origin);
  const draft = validDraft(origin, {
    environments: [{ name: 'local', base_url: baseUrl, production: false, data_class: 'synthetic' }],
  });
  await runMain(['init', '--project-id', 'demo', '--draft', writeDraft(work, draft)]);
  const pf = path.join(home, 'projects', 'demo', 'project-profile.json');
  fs.writeFileSync(pf, JSON.stringify({ ...readJ(pf), status: 'APPROVED', approved_by: 'Alice', repo_config_sha256: sha256Text(cfg) }, null, 2));
  const id = (await sy('new', '--project-id', 'demo', '--mode', 'test')).run_id as string;
  runs.push(id);
  const dir = path.join(home, 'runs', 'demo', id);
  expect((await sy('preflight', '--run-id', id)).status).toBe('PASS');
  expect((await sy('acquire', '--run-id', id, '--from-pr', '101', '--to-pr', '101')).status).toBe('PASS');
  expect((await sy('confirm-scope', '--run-id', id, '--approved-by', 'owner')).status).toBe('DONE');
  expect((await sy('analyze', '--run-id', id)).status).toBe('PASS');
  if (o.confirmAnalysis !== false) expect((await sy('confirm-analysis', '--run-id', id, '--approved-by', 'owner')).status).toBe('DONE');
  const planArgs = ['smoke-plan', '--run-id', id];
  if (o.site) {
    const cases = [{ id: 'C1', pr: 'PR101', role: 'clerk', item: 'login', steps: [{ action: 'goto', url: '/' }, { action: 'expect-visible', selector: '#go' }] }];
    const file = path.join(work, 'cases.json');
    fs.writeFileSync(file, JSON.stringify({ cases }));
    planArgs.push('--path', file);
  }
  if (o.confirmAnalysis !== false) {
    expect((await sy(...planArgs)).status).toMatch(/^(PASS|DONE)$/);
    if (o.confirmPlan !== false) expect((await sy('confirm-test-plan', '--run-id', id, '--approved-by', 'owner')).status).toBe('DONE');
  }
  return { id, dir, port, baseUrl };
}

const pe = (id: string, ...extra: string[]) => sy('prepare-env', '--run-id', id, ...extra);
const reasons = (r: { reasons?: string[] }) => (r.reasons ?? []).join('\n');
const get = async (url: string): Promise<number> => (await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10000) })).status;

// ---------------------------------------------------------------- G2 gate checks

test('T04c1 prepare-env before a person confirms the analysis is NEED_USER ANALYSIS_NOT_CONFIRMED and takes no lock', async () => {
  const { id, dir } = await ready({ confirmAnalysis: false });
  const r = await pe(id);
  expect(r.status).toBe('NEED_USER');
  expect(reasons(r)).toContain('ANALYSIS_NOT_CONFIRMED');
  expect(fs.existsSync(path.join(home, 'locks', 'env-local.lock'))).toBe(false);
  expect(readJ(path.join(dir, 'evidence', 'gates', 'G2.json')).status).toBe('NEED_USER');
});

test('prepare-env before the test plan is confirmed is NEED_USER TEST_PLAN_NOT_CONFIRMED', async () => {
  const { id } = await ready({ confirmPlan: false });
  const r = await pe(id);
  expect(r.status).toBe('NEED_USER');
  expect(reasons(r)).toContain('TEST_PLAN_NOT_CONFIRMED');
});

test('prepare-env reasons follow --lang zh-TW: the code stays, the text is Chinese', async () => {
  const { id } = await ready({ confirmPlan: false });
  const r = await pe(id, '--lang', 'zh-TW');
  expect(r.status).toBe('NEED_USER');
  const line = reasons(r);
  expect(line.startsWith('TEST_PLAN_NOT_CONFIRMED: ')).toBe(true);
  expect(line.slice(line.indexOf(': ') + 2)).toMatch(/[一-鿿]/);
});

test('prepare-env before acquire is BLOCKED on G1', async () => {
  await ready();
  const id = (await sy('new', '--project-id', 'demo', '--mode', 'test')).run_id as string;
  const r = await pe(id);
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('G1 not passed');
});

test('T05j G2 passes, holds lock env-local, keeps the run RUNNING and records the gate', async () => {
  const { id, dir } = await ready();
  const r = await pe(id);
  expect(r).toMatchObject({ command: 'prepare-env', status: 'PASS', environment: 'local', env_update_partial: [] });
  expect(readJ(path.join(home, 'locks', 'env-local.lock')).run_id).toBe(id);
  const g2 = readJ(path.join(dir, 'evidence', 'gates', 'G2.json'));
  expect(g2.status).toBe('PASS');
  expect(g2.detail).toMatchObject({ environment: 'local', lock: 'env-local', site_started: false });
  expect(readJ(path.join(dir, 'state.json'))).toMatchObject({ status: 'RUNNING', phases: { '03_prepare_env': { status: 'PASS' } } });
  expect(fs.existsSync(path.join(dir, 'artifacts', 'site.json'))).toBe(false);
  // G3 refuses to run without this file.
  const env = readJ(path.join(dir, 'testing', 'testing-env.json'));
  expect(Object.keys(env).sort()).toEqual(
    ['at', 'base_url', 'commit_range', 'depth', 'environment', 'external_evidence_manifest', 'repo_path', 'scope_prs', 'site_started'].sort(),
  );
  expect(env).toMatchObject({ environment: 'local', site_started: false, repo_path: path.join(dir, 'source') });
  expect((await pe(id)).status).toBe('PASS'); // the lock is re-entrant
});

test('T05g an environment locked by another run is BLOCKED RESOURCE_LOCKED naming the owner', async () => {
  const { id } = await ready();
  expect(enterLock('env-local', 'other-run').acquired).toBe(true);
  const r = await pe(id);
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toMatch(/RESOURCE_LOCKED: .*local.*other-run/);
  // T05h (lock-break refuses a live owner) and T05i (a person breaks a stale lock) belong to the human-decision tests.
});

test('evaluateG2 reasons follow zh-TW: the code stays, the text is Chinese', () => {
  beginCall('zh-TW');
  try {
    const r = evaluateG2({ environment: 'local', environments: [] });
    expect(r.reason.startsWith('ENVIRONMENT_INVALID: ')).toBe(true);
    expect(r.reason).toMatch(/[一-鿿]/);
    expect(r.reason).toContain('local');
  } finally {
    beginCall();
  }
});

test('evaluateG2: missing environment, non-local base_url and a local one', () => {
  const env = (base_url: string) => ({ name: 'local', base_url, production: false as const, data_class: 'synthetic' as const });
  expect(evaluateG2({ environment: 'local', environments: [] })).toEqual({ ok: false, reason: 'ENVIRONMENT_INVALID: local is missing from the project profile' });
  expect(evaluateG2({ environment: 'local', environments: [env('http://example.invalid:3000/')] }).reason).toMatch(/^ENVIRONMENT_NOT_LOCAL:/);
  expect(evaluateG2({ environment: 'local', environments: [env('http://localhost.evil.invalid/')] }).ok).toBe(false);
  for (const u of ['http://localhost:3000', 'http://127.0.0.1/', 'https://localhost/x', 'http://[::1]:8080/']) {
    expect(evaluateG2({ environment: 'local', environments: [env(u)] })).toMatchObject({ ok: true });
  }
});

// ---------------------------------------------------------------- environment update

const envFiles = { ...SQL, 'config/app.json': CONFIG_AFTER };
const updateReady = () => ready({ files: envFiles, before: { 'config/app.json': CONFIG_BEFORE } });
const apply = (p = 'migrations/001_add.sql', extra: object = {}) => ({ path: p, result: 'PASS', exit_code: 0, problem_count: 0, ...extra });
const goodReport = () => ({
  reported_by: 'engineer',
  sql: [apply(), apply('migrations/002_x_8_post-check.sql')],
  config_keys_reported: ['FeatureA', 'FeatureB'],
});
function report(body: unknown, name = 'env-update.json'): string {
  const p = path.join(work, name);
  fs.writeFileSync(p, JSON.stringify(body));
  return p;
}
const check = (id: string, p: string) => sy('env-update-check', '--run-id', id, '--path', p);
const approveUpdate = (id: string) => sy('record-approval', '--run-id', id, '--action', 'test-env-update', '--approved-by', 'owner');

test('T05a SQL and config changes must be applied and verified first: NEED_USER ENV_UPDATE_PENDING', async () => {
  const { id } = await updateReady();
  const r = await pe(id);
  expect(r.status).toBe('NEED_USER');
  expect(reasons(r)).toContain('ENV_UPDATE_PENDING');
});

test('T05b an env update without a prior test-env-update approval is BLOCKED, recorded as BLOCKED, and G2 stays pending', async () => {
  const { id, dir } = await updateReady();
  const r = await check(id, report(goodReport()));
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('no test-env-update approval recorded before the update');
  expect(readJ(path.join(dir, 'evidence', 'env-update.json')).status).toBe('BLOCKED');
  expect((await pe(id)).status).toBe('NEED_USER');
});

test('T05d verified SQL results and config key names pass; prepare-env then passes G2 with no values anywhere', async () => {
  const { id, dir } = await updateReady();
  expect((await approveUpdate(id)).status).toBe('DONE');
  const r = await check(id, report(goodReport()));
  expect(r).toMatchObject({ status: 'PASS', reasons: [], partial: [] });
  const ev = readJ(path.join(dir, 'evidence', 'env-update.json'));
  expect(ev).toMatchObject({ status: 'PASS', reasons: [], partial: [], reported_by: 'engineer' });
  expect(ev.target_sha).toMatch(/^[0-9a-f]{40}$/);
  expect(ev.config_keys_reported).toEqual(['FeatureA', 'FeatureB']);
  expect(JSON.stringify(r)).toContain('"config_keys_reported":["FeatureA","FeatureB"]');
  const g = await pe(id);
  expect(g.status).toBe('PASS');
  for (const out of [JSON.stringify(r), JSON.stringify(g), fs.readFileSync(path.join(dir, 'evidence', 'env-update.json'), 'utf8')]) {
    expect(out).not.toContain('SECRETVALUE');
  }
});

test('config keys: an added key missing on the site and a removed key still present are named', async () => {
  const { id } = await updateReady();
  await approveUpdate(id);
  const missing = await check(id, report({ ...goodReport(), config_keys_reported: ['FeatureA'] }));
  expect(missing.status).toBe('BLOCKED');
  expect(reasons(missing)).toContain('config key missing on test site: FeatureB');
  const stale = await check(id, report({ ...goodReport(), config_keys_reported: ['FeatureA', 'FeatureB', 'Old'] }));
  expect(stale.status).toBe('BLOCKED');
  expect(reasons(stale)).toContain('config key should be removed on test site: Old');
  const none = await check(id, report({ reported_by: 'engineer', sql: goodReport().sql }));
  expect(reasons(none)).toContain('config_keys_reported is missing; key names cannot be checked');
});

test('T05d2 a rollback script is not required as applied', async () => {
  const { id } = await updateReady();
  await approveUpdate(id);
  expect((await check(id, report(goodReport()))).status).toBe('PASS');
});

test('T05d3 a rollback script reported as run during the update blocks', async () => {
  const { id } = await updateReady();
  await approveUpdate(id);
  const body = goodReport();
  body.sql.push(apply('migrations/002_x_9_rollback.sql'));
  const r = await check(id, report(body));
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('SQL rollback script reported as run during the update: migrations/002_x_9_rollback.sql');
  body.sql[2] = { path: 'migrations/002_x_9_rollback.sql', result: 'NOT_RUN' } as never;
  expect((await check(id, report(body))).status).toBe('PASS');
});

test('T05d4 a post-deploy check script is still required, and unreported SQL is named', async () => {
  const { id } = await updateReady();
  await approveUpdate(id);
  const r = await check(id, report({ ...goodReport(), sql: [apply()] }));
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('SQL not reported: migrations/002_x_8_post-check.sql');
  expect((await check(id, report({ ...goodReport(), sql: [] }))).reasons).toContain('SQL not reported: migrations/001_add.sql');
});

test('T05d8 an unreadable result file is RESULT_FILE_UNREADABLE, not unreported SQL', async () => {
  const { id, dir } = await updateReady();
  await approveUpdate(id);
  const r = await check(id, path.join(work, 'no-such-result.json'));
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('RESULT_FILE_UNREADABLE');
  expect(reasons(r)).not.toContain('SQL not reported');
  fs.writeFileSync(path.join(work, 'bad.json'), '{ nope');
  expect(reasons(await check(id, path.join(work, 'bad.json')))).toContain('RESULT_FILE_UNREADABLE');
  expect(fs.existsSync(path.join(dir, 'evidence', 'env-update.json'))).toBe(false);
});

test('T05d5 PARTIAL needs a reason; T05d6 a post-check is never PARTIAL; failures and problem counts block', async () => {
  const { id } = await updateReady();
  await approveUpdate(id);
  const chk = apply('migrations/002_x_8_post-check.sql');
  const partial = { path: 'migrations/001_add.sql', result: 'PARTIAL', exit_code: 1 };
  expect(reasons(await check(id, report({ ...goodReport(), sql: [partial, chk] })))).toContain('SQL PARTIAL without a reason: migrations/001_add.sql');
  expect(reasons(await check(id, report({ ...goodReport(), sql: [{ ...partial, reason: ' ' }, chk] })))).toContain('SQL PARTIAL without a reason');
  const badChk = { path: 'migrations/002_x_8_post-check.sql', result: 'PARTIAL', reason: 'x' };
  expect(reasons(await check(id, report({ ...goodReport(), sql: [apply(), badChk] })))).toContain('SQL post-check cannot be PARTIAL: migrations/002_x_8_post-check.sql');
  expect(reasons(await check(id, report({ ...goodReport(), sql: [apply('migrations/001_add.sql', { result: 'FAIL', exit_code: 2 }), chk] })))).toContain('SQL failed: migrations/001_add.sql');
  expect(reasons(await check(id, report({ ...goodReport(), sql: [apply(), { ...chk, problem_count: 3 }] })))).toContain('SQL post-check problem_count=3: migrations/002_x_8_post-check.sql');
});

test('T05d7 an accepted PARTIAL passes and is recorded in the evidence', async () => {
  const { id, dir } = await updateReady();
  await approveUpdate(id);
  const partial = { path: 'migrations/001_add.sql', result: 'PARTIAL', exit_code: 1, reason: 'backfill limited to one county by the owner' };
  const r = await check(id, report({ ...goodReport(), sql: [partial, apply('migrations/002_x_8_post-check.sql')] }));
  expect(r.status).toBe('PASS');
  expect(r.partial.join(' ')).toContain('one county');
  expect(readJ(path.join(dir, 'evidence', 'env-update.json')).partial.join(' ')).toContain('one county');
  const g = await pe(id);
  expect(g.status).toBe('PASS');
  expect(g.env_update_partial.join(' ')).toContain('one county');
});

test('an env-update.json for another target SHA does not satisfy G2', async () => {
  const { id, dir } = await updateReady();
  await approveUpdate(id);
  await check(id, report(goodReport()));
  const p = path.join(dir, 'evidence', 'env-update.json');
  fs.writeFileSync(p, JSON.stringify({ ...readJ(p), target_sha: 'f'.repeat(40) }));
  const r = await pe(id);
  expect(r.status).toBe('NEED_USER');
  expect(reasons(r)).toContain('ENV_UPDATE_PENDING');
});

// ---------------------------------------------------------------- record-approval

test('record-approval writes approvals/<action>-<target>.json in the REF1 6.20 shape', async () => {
  const { id, dir } = await ready();
  const r = await sy('record-approval', '--run-id', id, '--action', 'standalone-override', '--approved-by', 'owner', '--valid-hours', '2', '--reason', 'checked with the team');
  expect(r).toMatchObject({ command: 'record-approval', status: 'DONE', action: 'standalone-override', target_id: 'any' });
  const rec = readJ(path.join(dir, 'approvals', 'standalone-override-any.json'));
  expect(rec).toMatchObject({ run_id: id, action: 'standalone-override', target_id: 'any', package_sha256: '', delivery_fingerprint: '', approved_by: 'owner', note: 'checked with the team' });
  expect(Date.parse(rec.expires_at) - Date.parse(rec.approved_at)).toBe(2 * 3600 * 1000);
  expect(r.expires_at).toBe(rec.expires_at);
  const t = await sy('record-approval', '--run-id', id, '--action', 'test-env-update', '--approved-by', 'owner', '--target-id', 'lab-1');
  expect(t.target_id).toBe('lab-1');
  expect(fs.existsSync(path.join(dir, 'approvals', 'test-env-update-lab-1.json'))).toBe(true);
});

test('record-approval refuses deploy and sql-timing from a non-TTY caller and any unknown action', async () => {
  const { id, dir } = await ready();
  for (const action of ['deploy', 'sql-timing']) {
    const r = await sy('record-approval', '--run-id', id, '--action', action, '--approved-by', 'owner');
    expect(r.status).toBe('BLOCKED');
    expect(r.reasons).toEqual(['HUMAN_TTY_REQUIRED']);
    expect(fs.existsSync(path.join(dir, 'approvals', `${action}-any.json`))).toBe(false);
  }
  expect((await sy('record-approval', '--run-id', id, '--action', 'launch', '--approved-by', 'owner')).code).toBe('INVALID_ARGUMENT');
  expect((await sy('record-approval', '--run-id', id, '--action', 'test-env-update')).code).toBe('INVALID_ARGUMENT');
  expect((await sy('record-approval', '--run-id', id, '--action', 'test-env-update', '--approved-by', 'o', '--valid-hours', '0')).code).toBe('INVALID_ARGUMENT');
});

// ---------------------------------------------------------------- build and site start

test('a failing build is BLOCKED BUILD_FAILED with the last two output lines and a log', async () => {
  const { id, dir } = await ready({
    commands: { install: 'node -e "console.log(1)"', build: `node -e "console.log('line-a');console.log('line-b');console.log('line-c');process.exit(2)"` },
  });
  const r = await pe(id);
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toMatch(/^BUILD_FAILED: build exited 2/);
  expect(reasons(r)).toContain('line-b');
  expect(reasons(r)).toContain('line-c');
  expect(reasons(r)).not.toContain('line-a');
  expect(fs.readFileSync(path.join(dir, 'artifacts', 'build.log'), 'utf8')).toContain('line-a');
  expect(readJ(path.join(dir, 'evidence', 'gates', 'G2.json')).status).toBe('BLOCKED');
});

test('install and build run in the run clone, install first', async () => {
  const { id, dir } = await ready({
    commands: { install: `node -e "require('fs').writeFileSync('order.txt','install')"`, build: `node -e "require('fs').appendFileSync('order.txt',' build')"` },
  });
  expect((await pe(id)).status).toBe('PASS');
  expect(fs.readFileSync(path.join(dir, 'source', 'order.txt'), 'utf8')).toBe('install build');
});

test('T05s2 --start-site refuses a port that is already in use and writes no site.json', async () => {
  const { id, dir, port } = await ready({ site: true });
  await hold(port);
  const r = await pe(id, '--start-site');
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('PORT_IN_USE');
  expect(fs.existsSync(path.join(dir, 'artifacts', 'site.json'))).toBe(false);
  expect(fs.existsSync(path.join(home, 'locks', `port-${port}.lock`))).toBe(false);
});

test('--start-site without commands.start_site is BLOCKED START_SITE_NOT_CONFIGURED', async () => {
  const { id } = await ready();
  const r = await pe(id, '--start-site');
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('START_SITE_NOT_CONFIGURED');
});

test('SITE_START_FAILED when the site exits at once, with its last output, and nothing is left running', async () => {
  const { id, dir, port } = await ready({ site: true, commands: { start_site: `node -e "console.log('crashing now');process.exit(3)"` } });
  const r = await pe(id, '--start-site');
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('SITE_START_FAILED');
  expect(reasons(r)).toContain('crashing now');
  expect(fs.existsSync(path.join(dir, 'artifacts', 'site.json'))).toBe(false);
  expect(fs.existsSync(path.join(home, 'locks', `port-${port}.lock`))).toBe(false);
});

test('a health_url outside localhost is refused before anything starts', async () => {
  const { id, dir } = await ready({ site: true, commands: { health_url: 'http://example.invalid/health' } });
  const r = await pe(id, '--start-site');
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('ENVIRONMENT_NOT_LOCAL');
  expect(fs.existsSync(path.join(dir, 'artifacts', 'site.json'))).toBe(false);
});

test('Review Focus 2: SHIPYARD_HOME and origin paths with spaces and non-ASCII text: G2 PASS, the site answers 200, stop-site ends it', async () => {
  expect(home).toContain('home dir 專案');
  expect(work).toContain(' ');
  const { id, dir, port, baseUrl } = await ready({ site: true });
  const r = await pe(id, '--start-site');
  expect(r).toMatchObject({ status: 'PASS', site: { port, url: baseUrl } });
  expect(await get(baseUrl)).toBe(200);
  const s = readJ(path.join(dir, 'artifacts', 'site.json'));
  expect(Object.keys(s).sort()).toEqual(['cwd', 'pid', 'port', 'started_at', 'started_at_os']);
  expect(s.started_at_os).toBe(processStart(s.pid));
  expect(s).toMatchObject({ port, cwd: path.join(dir, 'source') });
  expect(Number.isInteger(s.pid)).toBe(true);
  expect(readJ(path.join(home, 'locks', `port-${port}.lock`)).run_id).toBe(id);
  expect(readJ(path.join(dir, 'evidence', 'gates', 'G2.json')).detail).toMatchObject({ site_started: true });

  const stop = await sy('stop-site', '--run-id', id);
  expect(stop).toMatchObject({ command: 'stop-site', status: 'DONE', stopped: true });
  expect(fs.existsSync(path.join(dir, 'artifacts', 'site.json'))).toBe(false);
  expect(fs.existsSync(path.join(home, 'locks', `port-${port}.lock`))).toBe(false);
  await expect(get(baseUrl)).rejects.toThrow();
  expect(() => process.kill(s.pid, 0)).toThrow();
  expect((await sy('stop-site', '--run-id', id)).stopped).toBe(false);
});

test('F3 stop-site does not kill a pid whose start time differs: BLOCKED SITE_PROCESS_CHANGED, site.json kept', async () => {
  const { id, dir, port } = await ready();
  const file = path.join(dir, 'artifacts', 'site.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const site = { pid: process.pid, port, started_at: '2026-01-01T00:00:00Z', cwd: dir, started_at_os: 'not the real start time' };
  fs.writeFileSync(file, JSON.stringify(site));
  expect(enterLock(`port-${port}`, id).acquired).toBe(true);
  const r = await sy('stop-site', '--run-id', id);
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('SITE_PROCESS_CHANGED');
  expect(readJ(file)).toEqual(site);
  expect(() => process.kill(process.pid, 0)).not.toThrow(); // this test process is still here
  expect(fs.existsSync(path.join(home, 'locks', `port-${port}.lock`))).toBe(true);
  // a record without any identity is not trusted either
  fs.writeFileSync(file, JSON.stringify({ ...site, started_at_os: undefined }));
  expect((await sy('stop-site', '--run-id', id)).status).toBe('BLOCKED');
});

test('F3 stop-site on a pid that no longer exists is DONE, removes site.json and the port lock', async () => {
  const { id, dir, port } = await ready();
  const child = spawnSync(process.execPath, ['-e', '0']);
  expect(child.status).toBe(0);
  const dead = Number(spawnSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }).stdout.trim());
  const file = path.join(dir, 'artifacts', 'site.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ pid: dead, port, started_at: '2026-01-01T00:00:00Z', cwd: dir, started_at_os: 'old' }));
  enterLock(`port-${port}`, id);
  const r = await sy('stop-site', '--run-id', id);
  expect(r).toMatchObject({ status: 'DONE', stopped: true });
  expect(fs.existsSync(file)).toBe(false);
  expect(fs.existsSync(path.join(home, 'locks', `port-${port}.lock`))).toBe(false);
});
