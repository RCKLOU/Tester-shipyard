import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { runMain } from '../../src/cli.js';
import { processStart } from '../../src/core/exec.js';
import { git } from '../../src/core/git.js';
import { sha256File } from '../../src/core/hash.js';
import { enterLock, runLocks } from '../../src/core/locks.js';
import { ENGINE_VERSION } from '../../src/core/result.js';
import { discover, json, makeNodeRepo, tmp, validDraft, writeDraft } from '../helpers/project.js';
import { makeRepo } from '../helpers/repo.js';
import { gateValid, saveGate } from '../../src/core/gates.js';
import { loadRun } from '../../src/core/run.js';
import { readReservation, reserveTarget } from '../../src/deploy/reservation.js';
import { MODE_PLANS, setPhaseStatus, setRunState, type State } from '../../src/core/state.js';
import { runAtG4 } from '../helpers/delivery.js';
import { deliveryDir, deliveryFingerprint } from '../../src/deploy/delivery.js';

let home: string;
let work: string;
let repo: string;
const saved = process.env.SHIPYARD_HOME;
beforeEach(() => {
  home = tmp('shipyard-run-home-');
  work = tmp('shipyard-run-work-');
  process.env.SHIPYARD_HOME = home;
  repo = makeNodeRepo(path.join(work, 'repo')).dir;
});
afterEach(() => {
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});

const sy = async (...args: string[]) => json((await runMain(args)).stdout);
const profileFile = (id = 'demo') => path.join(home, 'projects', id, 'project-profile.json');
const readProfile = () => JSON.parse(fs.readFileSync(profileFile(), 'utf8'));
const writeProfile = (p: unknown) => fs.writeFileSync(profileFile(), JSON.stringify(p, null, 2));

/** Registers `demo` (discover + init) and flips it to APPROVED directly; the formal path is covered elsewhere. */
async function registerProject(approve = true) {
  await discover('demo', repo);
  await runMain(['init', '--project-id', 'demo', '--draft', writeDraft(work, validDraft(repo))]);
  if (approve) writeProfile({ ...readProfile(), status: 'APPROVED', approved_by: 'Alice', repo_config_sha256: 'absent' });
}

async function newRun(mode = 'test', extra: string[] = []) {
  const r = await sy('new', '--project-id', 'demo', '--mode', mode, ...extra);
  expect(r.status).toBe('DONE');
  const dir = path.join(home, 'runs', 'demo', r.run_id as string);
  return { id: r.run_id as string, dir };
}
const readState = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
const writeState = (dir: string, patch: Record<string, unknown>) =>
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ ...readState(dir), ...patch }, null, 2));
const readTask = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'task-profile.json'), 'utf8'));
const writeTask = (dir: string, patch: Record<string, unknown>) =>
  fs.writeFileSync(path.join(dir, 'task-profile.json'), JSON.stringify({ ...readTask(dir), ...patch }, null, 2));

function treeHash(root: string): string {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(`${p}=${sha256File(p)}`);
    }
  };
  walk(root);
  return out.join('|');
}

// ---------------------------------------------------------------- new

test('T01f new on an unapproved profile is BLOCKED PROFILE_NOT_APPROVED and writes no run', async () => {
  await registerProject(false);
  const r = await sy('new', '--project-id', 'demo', '--mode', 'test');
  expect(r).toMatchObject({ command: 'new', status: 'BLOCKED', reasons: ['PROFILE_NOT_APPROVED'] });
  expect(fs.existsSync(path.join(home, 'runs'))).toBe(false);
});

test('new on an unknown project is NEED_USER, not a guess', async () => {
  const r = await sy('new', '--project-id', 'nosuch', '--mode', 'test');
  expect(r.status).toBe('NEED_USER');
  expect(JSON.stringify(r.needs)).toContain('not registered');
});

test('T03a new creates the run folder, task profile, plan and PLANNED state', async () => {
  await registerProject();
  const r = await sy('new', '--project-id', 'demo', '--mode', 'full', '--target-id', 'prod-a', '--risk', 'low', '--depth', 'light', '--goal', 'ship it');
  expect(r.status).toBe('DONE');
  expect(r.summary).toMatch(/^Shipyard Profile: Run=\S+ Project=demo Mode=FULL Risk=low Depth=light -> 00_preflight\/01_acquire\/.*09_finalize$/);
  const dir = path.join(home, 'runs', 'demo', r.run_id as string);
  for (const sub of ['scope', 'testing', 'browser', 'evidence/gates', 'evidence/browser', 'approvals', 'artifacts', 'delivery']) {
    expect(fs.statSync(path.join(dir, ...sub.split('/'))).isDirectory()).toBe(true);
  }
  const task = readTask(dir);
  expect(task).toMatchObject({
    run_id: r.run_id,
    schema_version: '1.0',
    shipyard_version: ENGINE_VERSION,
    mode: 'full',
    goal: 'ship it',
    goal_state: 'DEPLOYMENT_VERIFIED',
    project_id: 'demo',
    deployment_target_id: 'prod-a',
    environment_name: 'local',
    risk: 'low',
    test_depth: 'light',
    repo_config_sha256: 'absent',
    project_profile_sha256: sha256File(profileFile()),
    project_profile_ref: profileFile(),
    plan_revision: 1,
    baseline_sha: null,
    target_sha: null,
    scope_hash: null,
  });
  expect(task.source).toEqual({ repo_url: repo, branch: 'main' });
  expect(task.required_gates).toEqual(['G0', 'G1', 'G2', 'G3', 'G4', 'G5', 'FINAL']);
  expect(task.browser).toMatchObject({ engine: 'playwright', mode: 'headed', slow_mo_ms: 300 });
  expect(readState(dir)).toMatchObject({ status: 'PLANNED', current_phase: '00_preflight', schema_version: '1.0', phases: {} });
  const plan = JSON.parse(fs.readFileSync(path.join(dir, 'workflow-plan.json'), 'utf8'));
  expect(plan).toMatchObject({ run_id: r.run_id, mode: 'full', plan_revision: 1 });
  expect(plan.phases).toHaveLength(10);
  expect(fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8')).toContain('"type":"created"');
});

test('new --mode prepare needs no gates beyond G0/G1 and no browser', async () => {
  await registerProject();
  const { dir } = await newRun('prepare');
  const task = readTask(dir);
  expect(task.required_gates).toEqual(['G0', 'G1']);
  expect(task.browser).toBeNull();
});

test('new --mode package --reuse-test-from-run drops phases 03 and 04 but keeps G2/G3', async () => {
  await registerProject();
  const { dir } = await newRun('package', ['--reuse-test-from-run', 'earlier-run']);
  const plan = JSON.parse(fs.readFileSync(path.join(dir, 'workflow-plan.json'), 'utf8'));
  expect(plan.phases).toEqual(['00_preflight', '01_acquire', '02_analyze', '05_package']);
  const task = readTask(dir);
  expect(task.reuse_test_from_run).toBe('earlier-run');
  expect(task.required_gates).toEqual(['G0', 'G1', 'G2', 'G3', 'G4']);
});

test('new rejects bad arguments', async () => {
  await registerProject();
  expect(await sy('new', '--project-id', 'demo', '--mode', 'deploy')).toMatchObject({ status: 'ERROR', code: 'MISSING_ARGUMENT' });
  expect(await sy('new', '--project-id', 'demo', '--mode', 'nope')).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
  expect(await sy('new', '--mode', 'test')).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
  expect(await sy('new', '--project-id', 'demo', '--mode', 'test', '--risk', 'huge')).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
});

// ---------------------------------------------------------------- status

test('T02 status without a run id is read-only and lists open and closed runs', async () => {
  await registerProject();
  const a = await newRun('prepare');
  const b = await newRun('prepare');
  await sy('cancel', '--run-id', b.id);
  const before = treeHash(home);
  const r = await sy('status');
  expect(treeHash(home)).toBe(before);
  expect(r.status).toBe('DONE');
  expect((r.open_runs as { run_id: string }[]).map((x) => x.run_id)).toEqual([a.id]);
  expect((r.closed_runs as { run_id: string; state: string }[])[0]).toMatchObject({ run_id: b.id, state: 'CANCELLED' });
});

test('status of an empty home is DONE with no runs', async () => {
  expect(await sy('status')).toMatchObject({ status: 'DONE', open_runs: [], closed_runs: [] });
});

test('status --run-id reports state, next phase and held locks, and writes nothing', async () => {
  await registerProject();
  const { id } = await newRun('test');
  enterLock('env-local', id);
  const before = treeHash(home);
  const r = await sy('status', '--run-id', id);
  expect(treeHash(home)).toBe(before);
  expect(r).toMatchObject({ status: 'DONE', run_id: id, state: 'PLANNED', mode: 'test', next_phase: '00_preflight', locks: ['env-local'] });
  expect(await sy('status', '--run-id', 'nope')).toMatchObject({ status: 'ERROR', code: 'RUN_NOT_FOUND' });
});

test('status of a missing run in zh-TW keeps the code and gives Chinese text', async () => {
  const r = await sy('status', '--run-id', 'does-not-exist', '--lang', 'zh-TW');
  expect(r).toMatchObject({ status: 'ERROR', code: 'RUN_NOT_FOUND' });
  expect(String(r.error).startsWith('RUN_NOT_FOUND: ')).toBe(true);
  expect(String(r.error).slice('RUN_NOT_FOUND: '.length)).toMatch(/[一-鿿]/);
});

// ---------------------------------------------------------------- preflight / G0

test('T03c preflight passes G0 on an approved profile and records the gate', async () => {
  await registerProject();
  const { id, dir } = await newRun('test');
  const r = await sy('preflight', '--run-id', id);
  expect(r).toMatchObject({ command: 'preflight', status: 'PASS', reasons: [] });
  expect((r.checks as { id: string }[]).map((c) => c.id)).toContain('git');
  const gate = JSON.parse(fs.readFileSync(path.join(dir, 'evidence', 'gates', 'G0.json'), 'utf8'));
  expect(gate).toMatchObject({ gate: 'G0', status: 'PASS', run_id: id });
  expect(gate.detail).toMatchObject({ doctor_status: 'PASS' });
  const state = readState(dir);
  expect(state.status).toBe('RUNNING');
  expect(state.phases['00_preflight'].status).toBe('PASS');
});

test('preflight BLOCKED when the profile changed after the run was created', async () => {
  await registerProject();
  const { id, dir } = await newRun('test');
  writeProfile({ ...readProfile(), approved_by: 'Someone Else' });
  const r = await sy('preflight', '--run-id', id);
  expect(r.status).toBe('BLOCKED');
  expect(r.reasons).toContain('project profile changed after the run was created; start a new run');
  expect(readState(dir).status).toBe('BLOCKED');
  expect(JSON.parse(fs.readFileSync(path.join(dir, 'evidence', 'gates', 'G0.json'), 'utf8')).status).toBe('BLOCKED');
});

test('preflight BLOCKED when the profile is no longer approved', async () => {
  await registerProject();
  const { id } = await newRun('prepare');
  writeProfile({ ...readProfile(), status: 'DRAFT' });
  const r = await sy('preflight', '--run-id', id);
  expect(r.status).toBe('BLOCKED');
  expect(r.reasons).toContain('project profile not approved');
});

test('preflight that throws while evaluating G0 records G0 FAIL and leaves the run PLANNED', async () => {
  await registerProject();
  const { id, dir } = await newRun('test');
  // loadRun reads the profile through the task's ref; evaluateG0 reads projects/<id>/ and finds it corrupt.
  const copy = path.join(work, 'profile-copy.json');
  fs.copyFileSync(profileFile(), copy);
  writeTask(dir, { project_profile_ref: copy });
  fs.writeFileSync(profileFile(), '{ not json');
  const r = await sy('preflight', '--run-id', id);
  expect(r).toMatchObject({ status: 'ERROR', code: 'JSON_INVALID' });
  expect(readState(dir).status).toBe('PLANNED');
  const gate = JSON.parse(fs.readFileSync(path.join(dir, 'evidence', 'gates', 'G0.json'), 'utf8'));
  expect(gate.status).toBe('FAIL');
  expect(gate.reasons[0]).toContain('G0_EVALUATION_FAILED');
});

test('preflight with only readiness needs is NEED_USER and the run waits', async () => {
  await registerProject();
  const { id, dir } = await newRun('test');
  fs.rmSync(path.join(home, 'projects', 'demo', 'discovery-src'), { recursive: true, force: true });
  const r = await sy('preflight', '--run-id', id);
  expect(r.status).toBe('NEED_USER');
  expect(JSON.stringify(r.reasons)).toContain('READINESS_DISCOVERY');
  expect(readState(dir).status).toBe('WAITING_USER');
});

test('T10f preflight on a cancelled run is RUN_CLOSED', async () => {
  await registerProject();
  const { id } = await newRun('prepare');
  await sy('cancel', '--run-id', id);
  expect(await sy('preflight', '--run-id', id)).toMatchObject({ status: 'ERROR', code: 'RUN_CLOSED' });
});

// ---------------------------------------------------------------- doctor

test('doctor passes with node, git and a writable home; integrity manifest is a WARN until built', async () => {
  const r = await sy('doctor');
  expect(r).toMatchObject({ command: 'doctor', status: 'PASS', shipyard_version: ENGINE_VERSION, runtime_root: home });
  const checks = r.checks as { id: string; status: string; detail: string }[];
  const byId = Object.fromEntries(checks.map((c) => [c.id, c]));
  expect(byId.node!.status).toBe('OK');
  expect(byId.git!.status).toBe('OK');
  expect(byId.runtime!.status).toBe('OK');
  expect(byId.integrity).toMatchObject({ status: 'WARN' });
  expect(byId.integrity!.detail).toContain('INTEGRITY_MANIFEST_MISSING');
  expect(fs.readdirSync(home).filter((n) => n.startsWith('.probe'))).toEqual([]);
});

test('doctor is BLOCKED when the home cannot be written', async () => {
  const blocker = path.join(work, 'file');
  fs.writeFileSync(blocker, 'x');
  process.env.SHIPYARD_HOME = path.join(blocker, 'sub');
  const r = await sy('doctor');
  expect(r.status).toBe('BLOCKED');
  expect((r.checks as { id: string; status: string }[]).find((c) => c.id === 'runtime')).toMatchObject({ status: 'FAIL' });
});

test('doctor --project-id checks the profile', async () => {
  const none = await sy('doctor', '--project-id', 'demo');
  expect(none.status).toBe('BLOCKED');
  expect((none.checks as { id: string; status: string }[]).find((c) => c.id === 'project-profile')).toMatchObject({ status: 'FAIL' });
  await registerProject(false);
  expect((await sy('doctor', '--project-id', 'demo')).status).toBe('BLOCKED');
  await registerProject();
  expect((await sy('doctor', '--project-id', 'demo')).status).toBe('PASS');
});

test('doctor warns about a lock whose run is missing or closed, not about a live one', async () => {
  await registerProject();
  const live = await newRun('prepare');
  const closed = await newRun('prepare');
  enterLock('env-live', live.id);
  enterLock('env-ghost', 'ghost-run');
  await sy('cancel', '--run-id', closed.id);
  enterLock('env-closed', closed.id); // taken after the cancel: its owner is terminal
  const checks = (await sy('doctor')).checks as { id: string; status: string; detail: string }[];
  const by = Object.fromEntries(checks.map((c) => [c.id, c]));
  expect(by['lock:env-live']!.status).toBe('OK');
  expect(by['lock:env-closed']!.status).toBe('WARN');
  expect(by['lock:env-ghost']!.status).toBe('WARN');
  expect(by['lock:env-ghost']!.detail).toContain('lock-break');
});

// ---------------------------------------------------------------- pause / resume-check / cancel

test('T10a pause releases locks but keeps the environment lock', async () => {
  await registerProject();
  const { id, dir } = await newRun('test');
  await sy('preflight', '--run-id', id);
  enterLock('env-local', id);
  enterLock('site-port', id);
  const r = await sy('pause', '--run-id', id, '--reason', 'lunch');
  expect(r).toMatchObject({ status: 'DONE', released: ['site-port'] });
  expect(readState(dir)).toMatchObject({ status: 'PAUSED', reason: 'lunch' });
  expect(runLocks(id).map((l) => l.resource)).toEqual(['env-local']);
});

test('pause from a production-open state is INVALID_TRANSITION and releases nothing', async () => {
  await registerProject();
  const { id, dir } = await newRun('test');
  enterLock('site-port', id);
  writeState(dir, { status: 'UNKNOWN' });
  expect(await sy('pause', '--run-id', id)).toMatchObject({ status: 'ERROR', code: 'INVALID_TRANSITION' });
  expect(runLocks(id)).toHaveLength(1);
});

test('T10b resume-check --apply re-verifies and moves a paused run to RUNNING at the next phase', async () => {
  await registerProject();
  const { id, dir } = await newRun('test');
  await sy('preflight', '--run-id', id);
  await sy('pause', '--run-id', id);
  const dry = await sy('resume-check', '--run-id', id);
  expect(dry).toMatchObject({ status: 'PASS', state: 'PAUSED', next_phase: '01_acquire', issues: [] });
  expect(readState(dir).status).toBe('PAUSED');
  const r = await sy('resume-check', '--run-id', id, '--apply');
  expect(r).toMatchObject({ status: 'PASS', state: 'RUNNING', next_phase: '01_acquire' });
  expect(r.gates).toMatchObject({ G0: 'valid' });
  expect(readState(dir)).toMatchObject({ status: 'RUNNING', current_phase: '01_acquire', reason: 'resumed after re-check' });
});

test('resume-check reports a stale gate without counting it as an issue', async () => {
  await registerProject();
  const { id, dir } = await newRun('test');
  await sy('preflight', '--run-id', id);
  writeTask(dir, { target_sha: 'a'.repeat(40) });
  const r = await sy('resume-check', '--run-id', id);
  expect(r.status).toBe('PASS');
  expect((r.gates as Record<string, string>).G0).toContain('STALE');
});

test('T10c resume-check detects a moved or dirty workspace', async () => {
  await registerProject();
  const { id, dir } = await newRun('test');
  const src = makeRepo(path.join(dir, 'source'), { 'a.txt': '1\n' });
  expect(git(['commit', '-q', '--allow-empty', '-m', 'two'], src.dir).code).toBe(0);
  writeTask(dir, { target_sha: src.sha });
  const moved = await sy('resume-check', '--run-id', id);
  expect(moved.status).toBe('BLOCKED');
  expect(JSON.stringify(moved.issues)).toContain('SOURCE_MOVED');
  expect(git(['reset', '-q', '--hard', src.sha], src.dir).code).toBe(0);
  expect((await sy('resume-check', '--run-id', id)).status).toBe('PASS');
  fs.writeFileSync(path.join(src.dir, 'a.txt'), 'changed\n');
  const dirty = await sy('resume-check', '--run-id', id);
  expect(dirty.status).toBe('BLOCKED');
  expect(JSON.stringify(dirty.issues)).toContain('SOURCE_DIRTY');
});

test('resume-check detects profile, version, schema and environment changes and does not apply', async () => {
  await registerProject();
  const { id, dir } = await newRun('test');
  await sy('pause', '--run-id', id);
  writeProfile({ ...readProfile(), approved_by: 'Someone Else' });
  writeTask(dir, { shipyard_version: 'shipyard-oss/0.0.1' });
  writeState(dir, { schema_version: '2.0' });
  fs.writeFileSync(path.join(dir, 'evidence', 'gates', 'G2.json'), JSON.stringify({ gate: 'G2', status: 'PASS', fingerprint: 'x' }));
  enterLock('env-local', 'another-run');
  const r = await sy('resume-check', '--run-id', id, '--apply');
  expect(r.status).toBe('BLOCKED');
  const issues = (r.issues as string[]).join('\n');
  for (const code of ['STATE_SCHEMA: 2.0', 'PROFILE_CHANGED', 'VERSION_CHANGED: run made by shipyard-oss/0.0.1', 'ENV_TAKEN']) {
    expect(issues).toContain(code);
  }
  expect(readState(dir).status).toBe('PAUSED');
});

test('T10e cancel releases every lock and cancels the run', async () => {
  await registerProject();
  const { id, dir } = await newRun('test');
  enterLock('env-local', id);
  enterLock('site-port', id);
  const r = await sy('cancel', '--run-id', id);
  expect(r).toMatchObject({ status: 'DONE', released: ['env-local', 'site-port'] });
  expect(readState(dir)).toMatchObject({ status: 'CANCELLED', reason: 'cancelled by user' });
  expect(runLocks(id)).toEqual([]);
  expect(await sy('cancel', '--run-id', id)).toMatchObject({ status: 'ERROR', code: 'RUN_CLOSED' });
});

test('cancel on a run in UNKNOWN is ERROR CANNOT_CANCEL and its locks stay', async () => {
  await registerProject();
  const { id, dir } = await newRun('test');
  enterLock('env-local', id);
  writeState(dir, { status: 'UNKNOWN' });
  expect(await sy('cancel', '--run-id', id)).toMatchObject({ status: 'ERROR', code: 'CANNOT_CANCEL' });
  expect(runLocks(id).map((l) => l.resource)).toEqual(['env-local']);
  expect(readState(dir).status).toBe('UNKNOWN');
});

// ---------------------------------------------------------------- retention

async function oldCancelledRun() {
  await registerProject();
  const { id, dir } = await newRun('test');
  makeRepo(path.join(dir, 'source'), { 'a.txt': '1\n' });
  fs.mkdirSync(path.join(dir, 'artifacts', 'staging'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'artifacts', 'staging', 'x'), 'x');
  fs.writeFileSync(path.join(dir, 'evidence', 'keep.txt'), 'evidence');
  await sy('cancel', '--run-id', id);
  writeState(dir, { updated_at: '2020-01-01T00:00:00Z' });
  return { id, dir };
}

test('T11a retention lists rebuildable folders and deletes nothing by default', async () => {
  const { id, dir } = await oldCancelledRun();
  const r = await sy('retention', '--older-than-days', '30');
  expect(r).toMatchObject({ status: 'DONE', applied: false, older_than_days: 30 });
  const items = r.items as { run_id: string; path: string }[];
  expect(items.map((i) => i.run_id)).toEqual([id, id]);
  expect(items.some((i) => i.path.endsWith('source'))).toBe(true);
  expect(items.some((i) => i.path.endsWith('staging'))).toBe(true);
  expect(fs.existsSync(path.join(dir, 'source'))).toBe(true);
});

test('T11b retention --apply removes the workspace but keeps evidence and events', async () => {
  const { dir } = await oldCancelledRun();
  const r = await sy('retention', '--older-than-days', '30', '--apply');
  expect(r.applied).toBe(true);
  expect(fs.existsSync(path.join(dir, 'source'))).toBe(false);
  expect(fs.existsSync(path.join(dir, 'artifacts', 'staging'))).toBe(false);
  expect(fs.existsSync(path.join(dir, 'events.jsonl'))).toBe(true);
  expect(fs.existsSync(path.join(dir, 'evidence', 'keep.txt'))).toBe(true);
});

test('retention skips open runs and runs younger than the limit', async () => {
  await registerProject();
  const open = await newRun('test');
  fs.mkdirSync(path.join(open.dir, 'source'));
  writeState(open.dir, { updated_at: '2020-01-01T00:00:00Z' });
  const young = await newRun('test');
  fs.mkdirSync(path.join(young.dir, 'source'));
  await sy('cancel', '--run-id', young.id);
  const r = await sy('retention', '--older-than-days', '30', '--apply');
  expect(r.items).toEqual([]);
  expect(fs.existsSync(path.join(open.dir, 'source'))).toBe(true);
  expect(fs.existsSync(path.join(young.dir, 'source'))).toBe(true);
});

test('retention rejects a bad day count', async () => {
  expect(await sy('retention', '--older-than-days', 'abc')).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
  expect(await sy('retention', '--older-than-days', '-1')).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
});

// ---------------------------------------------------------------- history

test('history lists targets with current, pending and recent events', async () => {
  const t = path.join(home, 'deployments', 'demo', 'prod-a');
  fs.mkdirSync(t, { recursive: true });
  fs.writeFileSync(path.join(t, 'current.json'), JSON.stringify({ sha: 'a'.repeat(40) }));
  fs.writeFileSync(path.join(t, 'history.jsonl'), Array.from({ length: 25 }, (_, i) => JSON.stringify({ n: i })).join('\n') + '\n');
  fs.mkdirSync(path.join(home, 'projects', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(home, 'projects', 'demo', 'scope-history.jsonl'), JSON.stringify({ scope_hash: 's' }) + '\n');
  const r = await sy('history', '--project-id', 'demo');
  expect(r.status).toBe('DONE');
  const targets = r.targets as { target_id: string; current: { sha: string }; pending: unknown; recent: { n: number }[] }[];
  expect(targets).toHaveLength(1);
  expect(targets[0]).toMatchObject({ target_id: 'prod-a', pending: null });
  expect(targets[0]!.current.sha).toBe('a'.repeat(40));
  expect(targets[0]!.recent).toHaveLength(20);
  expect(targets[0]!.recent[19]!.n).toBe(24);
  expect(r.confirmed_scopes).toEqual([{ scope_hash: 's' }]);
});

test('history requires a safe project id', async () => {
  expect(await sy('history')).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
  expect(await sy('history', '--project-id', '../x')).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
});

// ---------------------------------------------------------------- cancel / pause release what is running

const spawned: number[] = [];
afterEach(() => {
  for (const pid of spawned.splice(0)) {
    try {
      process.kill(pid);
    } catch {
      /* already gone */
    }
  }
});
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** A child that only waits; the pid is cleaned up after the test even if the command under test fails. */
function idle(): number {
  const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true, windowsHide: true });
  c.unref();
  spawned.push(c.pid!);
  return c.pid!;
}

/** A run with a recorded site, a locked port and one browser session with a profile folder. */
async function runWithProcesses(o: { siteStart?: string; browserStart?: string } = {}) {
  await registerProject();
  const { id, dir } = await newRun('test');
  const sitePid = idle();
  const browserPid = idle();
  fs.mkdirSync(path.join(dir, 'artifacts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'artifacts', 'site.json'), JSON.stringify({ pid: sitePid, port: 4567, started_at: 'x', cwd: dir, started_at_os: o.siteStart ?? processStart(sitePid) }));
  enterLock('port-4567', id);
  const sdir = path.join(dir, 'browser', 's1');
  fs.mkdirSync(path.join(sdir, 'profile'), { recursive: true });
  fs.writeFileSync(path.join(sdir, 'profile', 'Cookies'), 'login state');
  fs.writeFileSync(path.join(sdir, 'session.json'), JSON.stringify({ run_id: id, session: 's1', mode: 'test', browser_pid: browserPid, browser_start: o.browserStart ?? processStart(browserPid), port: 1 }));
  return { id, dir, sitePid, browserPid, sdir };
}
const gone = async (pid: number): Promise<boolean> => {
  for (let i = 0; i < 40 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  return !alive(pid);
};

for (const cmd of ['cancel', 'pause']) {
  test(`I3 ${cmd} stops the run's site and browser, deletes the browser profile and drops the port lock`, async () => {
    const { id, dir, sitePid, browserPid, sdir } = await runWithProcesses();
    const r = await sy(cmd, '--run-id', id);
    expect(r).toMatchObject({ status: 'DONE', site: 'stopped', browser_sessions: 1, warnings: [] });
    expect(await gone(sitePid)).toBe(true);
    expect(await gone(browserPid)).toBe(true);
    expect(fs.existsSync(path.join(sdir, 'profile'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'artifacts', 'site.json'))).toBe(false);
    expect(runLocks(id).map((l) => l.resource)).not.toContain('port-4567');
  });
}

test('I3 cancel leaves a process whose identity changed alone, reports it, and keeps the port lock', async () => {
  const { id, sitePid, browserPid, sdir } = await runWithProcesses({ siteStart: 'not-the-start', browserStart: 'not-the-start' });
  const r = await sy('cancel', '--run-id', id);
  expect(r.status).toBe('DONE');
  expect(r.site).toBe('changed');
  expect((r.warnings as string[]).join('\n')).toContain('SITE_PROCESS_CHANGED');
  expect((r.warnings as string[]).join('\n')).toContain('BROWSER_PID_NOT_VERIFIED');
  expect(alive(sitePid)).toBe(true);
  expect(alive(browserPid)).toBe(true);
  expect(fs.existsSync(path.join(sdir, 'profile'))).toBe(false);
  expect(runLocks(id).map((l) => l.resource)).toContain('port-4567');
});

test('I3 retention lists and removes a leftover browser profile of an old closed run', async () => {
  const { id, dir } = await oldCancelledRun();
  fs.mkdirSync(path.join(dir, 'browser', 's9', 'profile'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'browser', 's9', 'results.json'), '{}');
  const listed = await sy('retention', '--older-than-days', '30');
  expect((listed.items as { run_id: string; path: string }[]).some((i) => i.run_id === id && i.path.endsWith(path.join('s9', 'profile')))).toBe(true);
  await sy('retention', '--older-than-days', '30', '--apply');
  expect(fs.existsSync(path.join(dir, 'browser', 's9', 'profile'))).toBe(false);
  expect(fs.existsSync(path.join(dir, 'browser', 's9', 'results.json'))).toBe(true);
});

test('a run made with --lang zh-TW answers in Chinese on later commands without --lang', async () => {
  await registerProject();
  const { id } = await newRun('test', ['--lang', 'zh-TW']);
  writeProfile({ ...readProfile(), note: 'changed after the run started' });
  const savedLang = process.env.SHIPYARD_LANG;
  delete process.env.SHIPYARD_LANG;
  try {
    const r = await sy('resume-check', '--run-id', id);
    expect(r.status).toBe('BLOCKED');
    expect(r.note).toMatch(/[一-鿿]/);
    const issue = (r.issues as string[]).find((i) => i.startsWith('PROFILE_CHANGED: '));
    expect(issue).toMatch(/[一-鿿]/);
    expect(JSON.stringify(r)).not.toContain('Authorizations');
  } finally {
    if (savedLang === undefined) delete process.env.SHIPYARD_LANG;
    else process.env.SHIPYARD_LANG = savedLang;
  }
  expect((await sy('resume-check', '--run-id', id)).note).toContain('Authorizations');
});

// ---------------------------------------------------------------- deploy stage (M3a)

describe('deploy stage', () => {
  afterEach(() => {
    delete process.env.TEST_TGZ;
  });
  /** runAtG4 builds the gates directly; a real run also has phases 00-05 recorded as PASS. */
  const atG4 = async () => {
    const s = await runAtG4({ home, work });
    for (const p of MODE_PLANS.deploy.slice(0, 6)) setPhaseStatus(s.dir, p, 'PASS', 'test');
    return s;
  };
  const prep = async (id: string) => sy('deploy-prep', '--run-id', id);
  const finalPass = (id: string): void => {
    const run = loadRun(id);
    saveGate(run, 'FINAL', 'PASS', [], { delivery_fingerprint: deliveryFingerprint(deliveryDir(run))!.fingerprint });
  };
  const needsText = (r: { needs?: string[] }) => (r.needs ?? []).join('\n');

  test('status after G4 in deploy mode points at 06_deploy_prepare with the deploy-prep step', async () => {
    const s = await atG4();
    const r = await sy('status', '--run-id', s.id);
    expect(r).toMatchObject({ next_phase: '06_deploy_prepare' });
    expect(needsText(r)).toContain(`deploy-prep --run-id ${s.id}`);
    const rc = await sy('resume-check', '--run-id', s.id);
    expect(rc.next_phase).toBe('06_deploy_prepare');
    expect(needsText(rc)).toContain(`deploy-prep --run-id ${s.id}`);
  });

  test('a package-mode run has no deploy needs', async () => {
    const s = await runAtG4({ home, work, mode: 'package' });
    expect((await sy('status', '--run-id', s.id)).needs).toEqual([]);
  });

  test('after deploy-prep PASS status lists the four next steps; after FINAL it says to deploy by hand', async () => {
    const s = await atG4();
    expect((await prep(s.id)).status).toBe('PASS');
    const r = await sy('status', '--run-id', s.id);
    expect(r.state).toBe('READY_FOR_DEPLOYMENT');
    expect(r.needs).toHaveLength(4);
    expect(needsText(r)).toContain('final-gate');
    finalPass(s.id);
    const done = await sy('status', '--run-id', s.id);
    expect(done.needs).toHaveLength(1);
    expect(needsText(done)).not.toContain('record-backup');
  });

  test('a valid G5 and FINAL do not hide a later deploy-prep that stopped', async () => {
    const s = await atG4();
    expect((await prep(s.id)).status).toBe('PASS');
    finalPass(s.id);
    fs.rmSync(path.join(home, 'projects', 'demo', 'runbooks', 'prod.confirm.json'));
    const stopped = await prep(s.id);
    expect(stopped.status).toBe('NEED_USER');
    expect(gateValid(loadRun(s.id), 'FINAL')).toEqual({ valid: true, reason: '' });
    const r = await sy('status', '--run-id', s.id);
    expect(r).toMatchObject({ state: 'WAITING_USER', next_phase: '06_deploy_prepare' });
    expect(r.needs).toHaveLength(1);
    expect(needsText(r)).toContain(`deploy-prep --run-id ${s.id}`);
    const rc = await sy('resume-check', '--run-id', s.id);
    expect(rc.needs).toHaveLength(1);
    expect(needsText(rc)).toContain('deploy-prep');
  });

  // M3b Decision 7 (user-confirmed behaviour change): cancel releases the reservation instead of being BLOCKED.
  test('cancel while this run holds the target reservation releases it', async () => {
    const s = await atG4();
    expect((await prep(s.id)).status).toBe('PASS');
    reserveTarget('demo', 'prod', s.id, 'f'.repeat(64));
    const r = await sy('cancel', '--run-id', s.id);
    expect(r).toMatchObject({ command: 'cancel', status: 'DONE' });
    expect(r.released).toContain('target-reservation');
    expect(readState(s.dir).status).toBe('CANCELLED');
    expect(readReservation('demo', 'prod')).toBeNull();
    const hist = fs.readFileSync(path.join(home, 'deployments', 'demo', 'prod', 'history.jsonl'), 'utf8');
    expect(hist).toContain('reservation-released');
  });

  test('after cancel releases the target, another run can pass deploy-prep', async () => {
    const s = await atG4();
    expect((await prep(s.id)).status).toBe('PASS');
    reserveTarget('demo', 'prod', s.id, 'f'.repeat(64));
    const work2 = tmp('shipyard-cancel-work2-');
    try {
      const second = await runAtG4({ home, work: work2 });
      expect((await prep(second.id)).status).toBe('BLOCKED');
      expect((await sy('cancel', '--run-id', s.id)).status).toBe('DONE');
      expect(JSON.stringify(await prep(second.id))).not.toContain('TARGET_RESERVED');
    } finally {
      fs.rmSync(work2, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });

  test('cancel in DEPLOYED_PENDING_VERIFY is CANNOT_CANCEL and keeps the reservation', async () => {
    const s = await atG4();
    expect((await prep(s.id)).status).toBe('PASS');
    reserveTarget('demo', 'prod', s.id, 'f'.repeat(64));
    writeState(s.dir, { status: 'DEPLOYED_PENDING_VERIFY' });
    const out = await runMain(['cancel', '--run-id', s.id]);
    expect(json(out.stdout)).toMatchObject({ command: 'cancel', status: 'ERROR' });
    expect(out.stdout).toContain('CANNOT_CANCEL');
    expect(readReservation('demo', 'prod')?.run_id).toBe(s.id);
  });

  test('cancel is allowed when another run holds the reservation', async () => {
    const s = await atG4();
    expect((await prep(s.id)).status).toBe('PASS');
    reserveTarget('demo', 'prod', 'other-run', 'f'.repeat(64));
    expect((await sy('cancel', '--run-id', s.id)).status).toBe('DONE');
    expect(readReservation('demo', 'prod')?.run_id).toBe('other-run');
  });

  // M3b Task 8: after-deploy states list the exact command and show the matching phase.
  describe('after-deploy states', () => {
    const at = async (path_: State[]) => {
      const s = await atG4();
      expect((await prep(s.id)).status).toBe('PASS');
      finalPass(s.id);
      for (const st of path_) setRunState(s.dir, st, 'test');
      // the phase records the executors write
      if (path_.includes('DEPLOYED_PENDING_VERIFY')) setPhaseStatus(s.dir, '07_human_deploy', 'PASS', 'test');
      if (path_.includes('WAITING_FOLLOW_UP')) setPhaseStatus(s.dir, '08_verify', 'WAITING_USER', 'test');
      if (path_.includes('VERIFIED')) setPhaseStatus(s.dir, '08_verify', 'PASS', 'test');
      if (path_[0] === 'RECOVERY_REQUIRED') setPhaseStatus(s.dir, '07_human_deploy', 'FAIL', 'test');
      return s;
    };
    const cases: [string, State[], string, string[]][] = [
      ['DEPLOYED_PENDING_VERIFY', ['DEPLOYED_PENDING_VERIFY'], '08_verify', ['request report-verify --run-id']],
      ['WAITING_FOLLOW_UP', ['DEPLOYED_PENDING_VERIFY', 'WAITING_FOLLOW_UP'], '08_verify', ['request report-verify --run-id']],
      ['VERIFIED', ['DEPLOYED_PENDING_VERIFY', 'VERIFIED'], '09_finalize', ['record-review --run-id', 'request finalize --run-id', 'request report-verify --run-id']], // Ruling 12
      ['UNKNOWN', ['UNKNOWN'], '07_human_deploy', ['request report-deploy --run-id']],
      ['RECOVERY_REQUIRED', ['RECOVERY_REQUIRED'], '09_recover', ['recover-plan --run-id']],
      ['RECOVERY_PLAN_READY', ['RECOVERY_REQUIRED', 'RECOVERY_PLAN_READY'], '09_recover', ['request report-recovery --run-id']],
      ['RECOVERY_FAILED', ['RECOVERY_REQUIRED', 'RECOVERY_PLAN_READY', 'RECOVERY_FAILED'], '09_recover', ['recover-plan --run-id']],
    ];
    test.each(cases)('%s names its command and phase', async (_n, path_, phase, cmds) => {
      const s = await at(path_);
      const r = await sy('status', '--run-id', s.id);
      expect(r.next_phase).toBe(phase);
      expect(r.needs).toHaveLength(cmds.length);
      cmds.forEach((c, i) => expect(r.needs[i]).toContain(c));
      expect(needsText(r)).toContain(s.id);
    });
    test('READY_FOR_DEPLOYMENT with FINAL names report-deploy', async () => {
      const s = await at([]);
      const r = await sy('status', '--run-id', s.id);
      expect(r.needs).toHaveLength(1);
      expect(needsText(r)).toContain('request report-deploy --run-id');
      expect(needsText(r)).toContain('by hand');
    });
    test('a recovery state in zh-TW names the same command', async () => {
      const s = await at(['RECOVERY_REQUIRED']);
      const r = await sy('status', '--run-id', s.id, '--lang', 'zh-TW');
      expect(needsText(r)).toMatch(/[一-鿿]/);
      expect(needsText(r)).toContain(`recover-plan --run-id ${s.id}`);
    });
  });
});
