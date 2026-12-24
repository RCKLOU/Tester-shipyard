import fs from 'node:fs';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { runMain } from '../../src/cli.js';
import { git } from '../../src/core/git.js';
import * as tty from '../../src/core/tty.js';
import { fakeResults } from '../helpers/browser.js';
import { discover, json, tmp, validDraft, writeDraft } from '../helpers/project.js';
import { makeOrigin } from '../helpers/repo.js';
import { writeTgz } from '../helpers/tgz.js';

vi.mock('../../src/core/tty.js', () => ({
  isInteractive: vi.fn(() => false),
  prompt: vi.fn(async () => ''),
  say: vi.fn(),
}));
const promptMock = vi.mocked(tty.prompt);

let home: string;
let work: string;
let runId = '';
const saved = process.env.SHIPYARD_HOME;

beforeEach(() => {
  home = tmp('shipyard-e2e-home-');
  work = tmp('shipyard-e2e-work-');
  process.env.SHIPYARD_HOME = home;
  vi.mocked(tty.isInteractive).mockReturnValue(true);
  promptMock.mockReset();
});
afterEach(async () => {
  if (runId) await runMain(['stop-site', '--run-id', runId]);
  delete process.env.TEST_TGZ;
  vi.restoreAllMocks();
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const HOST_OS = process.platform === 'win32' ? 'windows' : 'linux';
const FIXTURE = path.join(import.meta.dirname, '..', 'fixtures', 'site-app');
function siteFiles(): Record<string, string> {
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

const SUITE =
  '<testsuites><testsuite name="a" tests="3" failures="0" errors="0" skipped="0">' +
  '<testcase name="t0"/><testcase name="t1"/><testcase name="t2"/></testsuite></testsuites>';
const GEN = [
  "const fs = require('fs');",
  "fs.mkdirSync('reports', { recursive: true });",
  `fs.writeFileSync('reports/junit.xml', ${JSON.stringify(SUITE)});`,
].join('\n');
/** The package command: copies the archive named by TEST_TGZ into the output folder it is given. */
const PACK = "const fs = require('fs'), path = require('path');\nfs.copyFileSync(process.env.TEST_TGZ, path.join(process.argv[2], 'pkg.tgz'));\n";
const CONFIG = JSON.stringify({
  commands: {
    install: null,
    build: null,
    test: 'node gen.js',
    test_report: 'reports/junit.xml',
    package: 'node pack.js {{out}}',
    start_site: 'node serve.js',
    stage_start: 'node serve.js',
  },
  package: { required: ['package.json'], forbidden_paths: [], tree_match: [] },
});
const SQL = {
  'migrations/001_add.sql': 'select 1;\n',
  'migrations/002_x_8_post-check.sql': 'select 2;\n',
  'migrations/002_x_9_rollback.sql': 'select 3;\n',
};
const DEPLOY = (db: string, config = 'None') =>
  ['## Deployment', `Database: ${db}`, `Config: ${config}`, 'Depends on: None', 'Outside the app: None', 'Acceptance: Open the page', 'Post-deploy checks: None'].join('\n');

/** Runs one command and asserts its status and exit code (the reasons ride along in the failure text). */
async function step(args: string[], status: string, code = 0): Promise<Record<string, any>> {
  const r = await runMain(args);
  const out = json(r.stdout);
  const detail = JSON.stringify(out.reasons ?? out.error ?? '');
  expect(`${args[0]}: ${out.status} / exit ${r.code} ${detail}`).toBe(`${args[0]}: ${status} / exit ${code} ${detail}`);
  return out;
}

interface Flow {
  port: number;
  id: string;
  dir: string;
  run: (cmd: string, ...rest: string[]) => string[];
}

/** The whole flow from discover to gate G4 PASS. `deploy` mode adds target prod (host OS) to the profile and the run. */
async function toG4(mode: 'package' | 'deploy'): Promise<Flow> {
  const ctx = await setupProject(mode);
  return driveToG4(mode, ctx, true);
}

interface Ctx {
  port: number;
  origin: string;
}

/** The project: three PRs in an origin, an approved profile and confirmed knowledge. */
async function setupProject(mode: 'package' | 'deploy'): Promise<Ctx> {
  const port = await freePort();
  // Three PRs: a merge commit with the site app, a squash, and a merge that touches migrations/.
  const { origin } = makeOrigin(work, [
    { pr: 101, style: 'merge', files: { ...siteFiles(), 'shipyard.config.json': CONFIG, 'gen.js': GEN, 'pack.js': PACK } },
    { pr: 102, style: 'squash', files: { 'src/b.js': 'module.exports = 2;\n' } },
    { pr: 103, style: 'merge', files: SQL },
  ]);

  // discover, init, approve-profile through a mocked terminal
  await discover('demo', origin);
  const env = { name: 'local', base_url: `http://localhost:${port}/`, production: false, data_class: 'synthetic' };
  const targets = mode === 'deploy' ? { targets: [{ target_id: 'prod', os: HOST_OS, label: 'Production' }] } : {};
  await step(['init', '--project-id', 'demo', '--draft', writeDraft(work, validDraft(origin, { environments: [env], ...targets }))], 'NEED_USER', 2);
  const req = await step(['request', 'approve-profile', '--project-id', 'demo'], 'NEED_USER', 2);
  promptMock.mockResolvedValueOnce(req.fingerprint8).mockResolvedValueOnce('Alice Lee');
  await step(['approve', req.code], 'DONE');
  await step(['knowledge-confirm', '--project-id', 'demo', '--approved-by', 'Alice Lee'], 'DONE');
  return { port, origin };
}

/** One run from `new` to gate G4 PASS. `recordBaseline` is false for a second run on a target that already has a version record. */
async function driveToG4(mode: 'package' | 'deploy', ctx: Ctx, recordBaseline: boolean): Promise<Flow> {
  const { port, origin } = ctx;
  const created = await step(['new', '--project-id', 'demo', '--mode', mode, ...(mode === 'deploy' ? ['--target-id', 'prod'] : [])], 'DONE');
  const id = (runId = created.run_id as string);
  const dir = path.join(home, 'runs', 'demo', id);
  const run = (cmd: string, ...rest: string[]): string[] => [cmd, '--run-id', id, ...rest];
  await step(run('preflight'), 'PASS');
  if (mode === 'deploy' && recordBaseline) {
    // the version running on the target is the commit before PR 101; a person records it through request and approve
    const root = git(['rev-list', '--max-parents=0', 'main'], origin).out[0]!;
    const bReq = await step(['request', 'baseline', '--project-id', 'demo', '--target-id', 'prod', '--sha', root], 'NEED_USER', 2);
    promptMock.mockResolvedValueOnce(bReq.fingerprint8).mockResolvedValueOnce('Alice Lee');
    await step(['approve', bReq.code], 'DONE');
  }
  const acquired = await step(run('acquire', '--from-pr', '101', '--to-pr', '103'), 'PASS');
  expect(acquired.knowledge).toEqual({ status: 'IN_SYNC', categories: [] });
  await step(run('confirm-scope', '--approved-by', 'owner'), 'DONE');

  const rows = [101, 102, 103].map((n) => ({
    pr: n,
    title: `Change ${n}`,
    state: 'MERGED',
    base: 'main',
    merged_at: '2026-01-02T03:04:05Z',
    body: DEPLOY(n === 103 ? Object.keys(SQL).join(', ') : 'None', n === 101 ? 'PORT, TEST_TGZ' : 'None'),
  }));
  const prFile = path.join(work, 'pr-input.json');
  fs.writeFileSync(prFile, JSON.stringify({ prs: rows }));
  await step(run('import-pr-details', '--path', prFile), 'PASS');
  const analysis = await step(run('analyze'), 'PASS');
  expect(analysis.risk).toBe('high');
  await step(run('confirm-analysis', '--approved-by', 'owner'), 'DONE');

  const cases = [101, 102, 103].map((n, i) => ({
    id: `C${i + 1}`,
    pr: `PR${n}`,
    role: 'clerk',
    item: 'login',
    steps: [{ action: 'goto', url: '/' }, { action: 'expect-visible', selector: '#go' }],
  }));
  const casesFile = path.join(work, 'cases.json');
  fs.writeFileSync(casesFile, JSON.stringify({ cases }));
  await step(run('smoke-plan', '--path', casesFile), 'PASS');
  await step(run('confirm-test-plan', '--approved-by', 'owner'), 'DONE');

  // the migration PR needs the test database updated first
  await step(run('prepare-env'), 'NEED_USER', 2);
  await step(run('record-approval', '--action', 'test-env-update', '--approved-by', 'owner'), 'DONE');
  const applied = (p: string) => ({ path: p, result: 'PASS', exit_code: 0, problem_count: 0 });
  const updateFile = path.join(work, 'env-update.json');
  fs.writeFileSync(updateFile, JSON.stringify({ reported_by: 'engineer', sql: [applied('migrations/001_add.sql'), applied('migrations/002_x_8_post-check.sql')] }));
  await step(run('env-update-check', '--path', updateFile), 'PASS');
  await step(run('prepare-env', '--start-site'), 'PASS');
  await step(run('run-tests'), 'PASS');

  // visible browser smoke on the source (fake results; no browser is launched)
  fakeResults(dir, 's1', { headed: true, caseIds: ['C1', 'C2', 'C3'] });
  await step(run('confirm-visible', '--session', 's1', '--approved-by', 'viewer'), 'DONE');
  await step(run('browser-evidence', '--session', 's1'), 'PASS');
  await step(run('gate', '--gate', 'G3'), 'PASS');

  // package, verify, stage and a package-bound smoke
  const files: Record<string, string> = {};
  for (const [f, text] of Object.entries(siteFiles())) if (f !== 'test.js') files[f] = text;
  process.env.TEST_TGZ = writeTgz(path.join(work, 'pkg.tgz'), files);
  const built = await step(run('package'), 'PASS');
  expect(built.warnings).toBeUndefined(); // knowledge confirmed and in sync
  await step(run('verify-package'), 'PASS');
  const staged = await step(run('stage-site', '--port', String(port)), 'PASS');
  expect(staged.url).toBe(`http://localhost:${port}/`);
  fakeResults(dir, 's2', { headed: true, caseIds: ['C1', 'C2', 'C3'], packageSha: built.fingerprint });
  await step(run('confirm-visible', '--session', 's2', '--approved-by', 'viewer'), 'DONE');
  await step(run('browser-evidence', '--session', 's2', '--package'), 'PASS');
  await step(run('gate', '--gate', 'G4'), 'PASS');
  return { port, id, dir, run };
}

test('GitHub node flow: discover to a verified package, with a migration PR and a staged site', async () => {
  const f = await toG4('package');
  const st = await step(f.run('status'), 'DONE');
  expect(st.state).toBe('PACKAGE_VERIFIED');
}, 180000);

const OKLINE = 'node -e "process.exit(0)" {{site_url}} {{package_path}}';
const rstep = (id: string) => ({ id, action: `do ${id}`, run: 'echo ok', expected: 'ok', stop_if: 'error' });

test('deploy mode reaches FINAL', async () => {
  const f = await toG4('deploy');
  const { id, dir, run } = f;
  const st = await step(run('status'), 'DONE');
  expect(st.next_phase).toBe('06_deploy_prepare');
  expect(st.needs.join('\n')).toContain('deploy-prep');

  const missing = await step(run('deploy-prep'), 'NEED_USER', 2);
  expect(missing.reasons.join('\n')).toContain('RUNBOOK_MISSING');

  // runbook-draft, fill every UNKNOWN, formal confirm through the mocked terminal
  const drafted = await step(['runbook-draft', '--project-id', 'demo', '--target-id', 'prod'], 'NEED_USER', 2);
  expect(drafted.unknown_fields.length).toBeGreaterThan(0);
  const rbFile = path.join(home, 'projects', 'demo', 'runbooks', 'prod.json');
  const draft = JSON.parse(fs.readFileSync(rbFile, 'utf8'));
  fs.writeFileSync(
    rbFile,
    JSON.stringify({
      ...draft,
      os: HOST_OS,
      migration_command: 'node -e "process.exit(0)" {{file}}',
      sections: { backup: [rstep('b1')], deploy: [rstep('d1')], verify: [rstep('v1')], rollback: [rstep('r1')] },
      rehearsal: [OKLINE],
    }),
  );
  const rbReq = await step(['request', 'runbook-confirm', '--project-id', 'demo', '--target-id', 'prod'], 'NEED_USER', 2);
  promptMock.mockResolvedValueOnce(rbReq.fingerprint8).mockResolvedValueOnce('Alice Lee');
  await step(['approve', rbReq.code], 'DONE');

  // the rehearsal runs when the staged site is built again
  await step(run('stop-site'), 'DONE');
  const staged = await step(run('stage-site', '--port', String(f.port)), 'PASS');
  expect(staged.rehearsal).toBe('PASS');
  await step(run('gate', '--gate', 'G4'), 'PASS');

  // PR 103's migrations have no order column, so a person confirms the order by file name
  const ordered = await step(run('deploy-prep'), 'NEED_USER', 2);
  expect(ordered.reasons.join(' ')).toContain('MIGRATION_ORDER_BY_NAME');
  const oReq = await step(['request', 'record-approval:sql-order', '--run-id', id], 'NEED_USER', 2);
  promptMock.mockResolvedValueOnce(oReq.fingerprint8).mockResolvedValueOnce('Alice Lee');
  await step(['approve', oReq.code], 'DONE');
  const prepared = await step(run('deploy-prep'), 'PASS');
  expect(prepared.state).toBe('READY_FOR_DEPLOYMENT');
  expect(prepared.needs).toHaveLength(4);
  const ready = await step(run('status'), 'DONE');
  expect(ready.needs).toHaveLength(4);

  await step(run('record-review', '--gate', 'release', '--result', 'pass', '--approved-by', 'Reviewer'), 'PASS');
  const appr = await step(['request', 'record-approval:deploy', '--run-id', id, '--target-id', 'prod'], 'NEED_USER', 2);
  promptMock.mockResolvedValueOnce(appr.fingerprint8).mockResolvedValueOnce('Alice Lee');
  await step(['approve', appr.code], 'DONE');
  const bk = await step(
    ['request', 'record-backup', '--run-id', id, '--target-id', 'prod', '--backup-ref', 'nightly-1', '--items', 'program,config,database', '--restorable', 'yes'],
    'NEED_USER',
    2,
  );
  promptMock.mockResolvedValueOnce(bk.fingerprint8).mockResolvedValueOnce('Alice Lee');
  await step(['approve', bk.code], 'DONE');
  const fin = await step(run('final-gate'), 'PASS');
  expect(fs.existsSync(fin.reservation)).toBe(true);
  expect((await step(run('status'), 'DONE')).needs.join('\n')).toContain('by hand');

  // the one generated script a test runs: read-only, it only checks the package files against their SHA-256
  const delivery = path.join(home, 'deliveries', `shipyard-oss_demo_${id}`);
  const verify =
    process.platform === 'win32'
      ? spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(delivery, 'scripts', '00_verify-package.ps1')], { encoding: 'utf8' })
      : spawnSync('bash', [path.join(delivery, 'scripts', '00_verify-package.sh')], { encoding: 'utf8' });
  expect(`exit ${verify.status} ${verify.stdout}${verify.stderr}`).toMatch(/^exit 0 /);
}, 240000);

// ---------------------------------------------------------------- after deploy (M3b)

/** request, then approve through the mocked terminal. Returns the approve output. */
async function formal(args: string[], status = 'DONE', code = 0): Promise<Record<string, any>> {
  const req = await step(args, 'NEED_USER', 2);
  promptMock.mockResolvedValueOnce(req.fingerprint8).mockResolvedValueOnce('Alice Lee');
  return step(['approve', req.code], status, code);
}

/** From G4 to FINAL. `firstRun` also writes and confirms the runbook; a later run on the same target reuses it. */
async function toFinal(f: Flow, firstRun: boolean): Promise<void> {
  const { id, run } = f;
  if (firstRun) {
    await step(['runbook-draft', '--project-id', 'demo', '--target-id', 'prod'], 'NEED_USER', 2);
    const rbFile = path.join(home, 'projects', 'demo', 'runbooks', 'prod.json');
    const draft = JSON.parse(fs.readFileSync(rbFile, 'utf8'));
    fs.writeFileSync(
      rbFile,
      JSON.stringify({
        ...draft,
        os: HOST_OS,
        migration_command: 'node -e "process.exit(0)" {{file}}',
        sections: { backup: [rstep('b1')], deploy: [rstep('d1')], verify: [rstep('v1')], rollback: [rstep('r1')] },
        rehearsal: [OKLINE],
      }),
    );
    await formal(['request', 'runbook-confirm', '--project-id', 'demo', '--target-id', 'prod']);
    await step(run('stop-site'), 'DONE');
    await step(run('stage-site', '--port', String(f.port)), 'PASS');
    await step(run('gate', '--gate', 'G4'), 'PASS');
  }
  await step(run('deploy-prep'), 'NEED_USER', 2);
  await formal(['request', 'record-approval:sql-order', '--run-id', id]);
  await step(run('deploy-prep'), 'PASS');
  await step(run('record-review', '--gate', 'release', '--result', 'pass', '--approved-by', 'Reviewer'), 'PASS');
  await formal(['request', 'record-approval:deploy', '--run-id', id, '--target-id', 'prod']);
  await formal(['request', 'record-backup', '--run-id', id, '--target-id', 'prod', '--backup-ref', 'nightly-1', '--items', 'program,config,database', '--restorable', 'yes']);
  await step(run('final-gate'), 'PASS');
}

/** Copies the delivery's checklist template with every item PASS and a line of evidence. */
function filledChecklist(id: string, name: string): string {
  const template = JSON.parse(fs.readFileSync(path.join(home, 'deliveries', `shipyard-oss_demo_${id}`, 'scripts', 'verify-checklist.template.json'), 'utf8'));
  const file = path.join(work, name);
  fs.writeFileSync(file, JSON.stringify({ ...template, items: template.items.map((i: object) => ({ ...i, verdict: 'PASS', evidence: 'checked by the engineer' })) }));
  return file;
}

/** Fills the rollback checklist template that recover-plan wrote (Ruling 11), every item PASS with evidence. */
function filledRollbackChecklist(id: string, name: string): string {
  const template = JSON.parse(fs.readFileSync(path.join(home, 'runs', 'demo', id, 'recovery', 'rollback-checklist.template.json'), 'utf8'));
  const file = path.join(work, name);
  fs.writeFileSync(file, JSON.stringify({ ...template, items: template.items.map((i: object) => ({ ...i, verdict: 'PASS', evidence: 'checked by the engineer' })) }));
  return file;
}

function verifyPackage(id: string): string {
  const delivery = path.join(home, 'deliveries', `shipyard-oss_demo_${id}`);
  const r =
    process.platform === 'win32'
      ? spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(delivery, 'scripts', '00_verify-package.ps1')], { encoding: 'utf8' })
      : spawnSync('bash', [path.join(delivery, 'scripts', '00_verify-package.sh')], { encoding: 'utf8' });
  return `exit ${r.status} ${r.stdout}${r.stderr}`;
}

const targetDir = (): string => path.join(home, 'deployments', 'demo', 'prod');

test('deploy mode reaches DEPLOYMENT_VERIFIED', async () => {
  const f = await toG4('deploy');
  await toFinal(f, true);
  const { id, run } = f;

  const reported = await formal(['request', 'report-deploy', '--run-id', id, '--result', 'success']);
  expect(reported.result.state).toBe('DEPLOYED_PENDING_VERIFY');
  let st = await step(run('status'), 'DONE');
  expect(st.next_phase).toBe('08_verify');
  expect(st.needs.join('\n')).toContain(`request report-verify --run-id ${id}`);

  const verified = await formal(['request', 'report-verify', '--run-id', id, '--result', 'pass', '--path', filledChecklist(id, 'verify.json')]);
  expect(verified.result.state).toBe('VERIFIED');
  st = await step(run('status'), 'DONE');
  expect(st.next_phase).toBe('09_finalize');
  expect(st.needs.join('\n')).toContain('--gate final');

  await step(run('record-review', '--gate', 'final', '--result', 'pass', '--approved-by', 'Reviewer'), 'PASS');
  const fin = await formal(['request', 'finalize', '--run-id', id]);
  expect(fin.result.state).toBe('DEPLOYMENT_VERIFIED');
  st = await step(run('status'), 'DONE');
  expect(st.state).toBe('DEPLOYMENT_VERIFIED');
  expect(st.needs).toEqual([]);
  expect(st.locks).toEqual([]); // the test-environment and port locks are released with the run
  expect(fs.existsSync(path.join(targetDir(), 'current.json'))).toBe(true);
  expect(fs.existsSync(path.join(targetDir(), 'pending.json'))).toBe(false);
  expect(verifyPackage(id)).toMatch(/^exit 0 /);
}, 300000);

test('failed deploy is rolled back', async () => {
  const f = await toG4('deploy');
  await toFinal(f, true);
  const { id, run } = f;

  const reported = await formal(['request', 'report-deploy', '--run-id', id, '--result', 'failed', '--note', 'never actually deployed']);
  expect(reported.result.state).toBe('RECOVERY_REQUIRED');
  let st = await step(run('status'), 'DONE');
  expect(st.next_phase).toBe('09_recover');
  expect(st.needs.join('\n')).toContain(`recover-plan --run-id ${id}`);

  await step(run('recover-plan'), 'DONE');
  st = await step(run('status'), 'DONE');
  expect(st.state).toBe('RECOVERY_PLAN_READY');
  expect(st.next_phase).toBe('09_recover');
  expect(st.needs.join('\n')).toContain('request report-recovery');

  const done = await formal(['request', 'report-recovery', '--run-id', id, '--result', 'rolled-back', '--path', filledRollbackChecklist(id, 'rollback.json')]);
  expect(done.result.state).toBe('ROLLED_BACK_VERIFIED');
  expect(fs.existsSync(path.join(targetDir(), 'pending.json'))).toBe(false);
  st = await step(run('status'), 'DONE');
  expect(st.state).toBe('ROLLED_BACK_VERIFIED');
  expect(st.needs).toEqual([]);
}, 300000);

test('a failed rollback stays open, then a second plan rolls back', async () => {
  const f = await toG4('deploy');
  await toFinal(f, true);
  const { id, run } = f;

  await formal(['request', 'report-deploy', '--run-id', id, '--result', 'failed']);
  await step(run('recover-plan'), 'DONE');
  const failed = await formal(['request', 'report-recovery', '--run-id', id, '--result', 'failed', '--note', 'restore script stopped']);
  expect(failed.result.state).toBe('RECOVERY_FAILED');
  expect(fs.existsSync(path.join(targetDir(), 'pending.json'))).toBe(true);
  let st = await step(run('status'), 'DONE');
  expect(st.state).toBe('RECOVERY_FAILED');
  expect(st.needs.join('|')).toContain(`recover-plan --run-id ${id}`);

  await step(run('recover-plan'), 'DONE');
  const done = await formal(['request', 'report-recovery', '--run-id', id, '--result', 'rolled-back', '--path', filledRollbackChecklist(id, 'rollback-2.json')]);
  expect(done.result.state).toBe('ROLLED_BACK_VERIFIED');
  const events = fs.readFileSync(path.join(targetDir(), 'history.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).event);
  expect(events).toContain('recovery-failed');
  expect(events).toContain('rolled-back-verified');
  st = await step(run('status'), 'DONE');
  expect(st.needs).toEqual([]);
}, 300000);

test('an unknown deploy result must be resolved before recovery', async () => {
  const f = await toG4('deploy');
  await toFinal(f, true);
  const { id, run } = f;

  const unknown = await formal(['request', 'report-deploy', '--run-id', id, '--result', 'unknown']);
  expect(unknown.result.state).toBe('UNKNOWN');
  expect((await step(run('status'), 'DONE')).state).toBe('UNKNOWN');
  const again = await formal(['request', 'report-deploy', '--run-id', id, '--result', 'unknown'], 'BLOCKED', 3);
  expect(JSON.stringify(again)).toContain('STILL_UNKNOWN');
  const failed = await formal(['request', 'report-deploy', '--run-id', id, '--result', 'failed']);
  expect(failed.result.state).toBe('RECOVERY_REQUIRED');
  await step(run('recover-plan'), 'DONE');
  expect((await step(run('status'), 'DONE')).state).toBe('RECOVERY_PLAN_READY');
}, 300000);

test('fix-forward after superseded starts from the last verified version', async () => {
  const ctx = await setupProject('deploy');
  const first = await driveToG4('deploy', ctx, true);
  await toFinal(first, true);
  const baseline = (await step(first.run('status'), 'DONE')).baseline_sha as string;
  expect(baseline).toMatch(/^[0-9a-f]{40}$/);

  await formal(['request', 'report-deploy', '--run-id', first.id, '--result', 'failed']);
  await step(first.run('recover-plan'), 'DONE');
  const sup = await formal(['request', 'report-recovery', '--run-id', first.id, '--result', 'superseded', '--note', 'fixed forward in the next run']);
  expect(sup.result.state).toBe('SUPERSEDED');
  const closed = await step(first.run('status'), 'DONE');
  expect(closed.state).toBe('SUPERSEDED');
  expect(closed.needs).toEqual([]);
  expect(fs.existsSync(path.join(targetDir(), 'pending.json'))).toBe(false);

  // a new run on the same target: acquire passes with the old baseline, then deploy-prep is not blocked by a reservation
  const second = await driveToG4('deploy', ctx, false);
  expect((await step(second.run('status'), 'DONE')).baseline_sha).toBe(baseline);
  await step(second.run('deploy-prep'), 'NEED_USER', 2);
  await formal(['request', 'record-approval:sql-order', '--run-id', second.id]);
  const prepared = await step(second.run('deploy-prep'), 'PASS');
  expect(prepared.state).toBe('READY_FOR_DEPLOYMENT');
  expect(JSON.stringify(prepared)).not.toContain('TARGET_RESERVED');
}, 420000);
