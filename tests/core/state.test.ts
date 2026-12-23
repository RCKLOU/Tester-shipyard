import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  MODE_GOAL,
  MODE_PLANS,
  PHASES,
  PRODUCTION_OPEN,
  STATES,
  TERMINAL,
  TRANSITIONS,
  assertTransition,
  nextPhase,
  setPhaseStatus,
  setRunState,
  stopPhase,
} from '../../src/core/state.js';
import { assertNotTerminal, loadRun, saveTask, type Run } from '../../src/core/run.js';
import { ProjectProfile, RepoConfig } from '../../src/project/profile.js';
import { readJson, writeJsonAtomic } from '../../src/core/store.js';
import { ShipyardError } from '../../src/core/result.js';

let tmp: string;
const savedHome = process.env.SHIPYARD_HOME;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-state-'));
  process.env.SHIPYARD_HOME = tmp;
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = savedHome;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return (e as ShipyardError).code;
  }
  return undefined;
};

function mkRun(state: string, project = 'p1', runId = 'r1'): string {
  const dir = path.join(tmp, 'runs', project, runId);
  writeJsonAtomic(path.join(dir, 'state.json'), {
    run_id: runId,
    project_id: project,
    schema_version: '1.0',
    status: state,
    current_phase: '00_preflight',
    reason: '',
    phases: {},
    created_at: 'x',
    updated_at: 'x',
  });
  return dir;
}

function minimalProfile() {
  return {
    schema_version: '1.0',
    project_id: 'p1',
    status: 'APPROVED',
    platform: { kind: 'github', repo_url: 'https://example.invalid/o/r', branch: 'main' },
    environments: [{ name: 'test', base_url: 'http://localhost:3000', production: false, data_class: 'synthetic' }],
    testing: { environment_name: 'test' },
    repo_config_sha256: 'abc',
  };
}

function mkFullRun(state: string): Run {
  const dir = mkRun(state);
  const ref = path.join(tmp, 'projects', 'p1', 'project-profile.json');
  writeJsonAtomic(path.join(dir, 'task-profile.json'), { run_id: 'r1', project_id: 'p1', project_profile_ref: ref });
  writeJsonAtomic(ref, minimalProfile());
  return loadRun('r1');
}

test('constants', () => {
  expect([...STATES]).toEqual([
    'PLANNED', 'RUNNING', 'WAITING_USER', 'BLOCKED', 'PAUSED', 'CANCELLED', 'PREPARED', 'TEST_PASSED',
    'PACKAGE_VERIFIED', 'READY_FOR_DEPLOYMENT', 'DEPLOYED_PENDING_VERIFY', 'DEPLOYMENT_VERIFIED',
    'RECOVERY_REQUIRED', 'RECOVERY_PLAN_READY', 'ROLLED_BACK_VERIFIED', 'UNKNOWN', 'WAITING_FOLLOW_UP',
    'VERIFIED', 'RECOVERY_FAILED', 'SUPERSEDED',
  ]);
  expect([...PHASES]).toEqual([
    '00_preflight', '01_acquire', '02_analyze', '03_prepare_env', '04_test', '05_package',
    '06_deploy_prepare', '07_human_deploy', '08_verify', '09_finalize', '09_recover',
  ]);
  expect(TERMINAL).toEqual(['CANCELLED', 'DEPLOYMENT_VERIFIED', 'ROLLED_BACK_VERIFIED', 'SUPERSEDED']);
  expect(PRODUCTION_OPEN).toHaveLength(7);
  expect(PHASES).toHaveLength(11);
  expect(MODE_PLANS.recover).toEqual(['00_preflight', '09_recover']);
  expect(MODE_GOAL.full).toBe('DEPLOYMENT_VERIFIED');
});

test('every pair in TRANSITIONS is accepted', () => {
  for (const [from, tos] of Object.entries(TRANSITIONS)) {
    for (const to of tos) {
      const dir = mkRun(from);
      setRunState(dir, to);
      expect(readJson<{ status: string }>(path.join(dir, 'state.json'))!.status).toBe(to);
    }
  }
});

test('every ordered pair not in TRANSITIONS (and not same-state) throws INVALID_TRANSITION', () => {
  for (const from of STATES) {
    for (const to of STATES) {
      if (from === to || TRANSITIONS[from].includes(to)) continue;
      const dir = mkRun(from);
      expect(code(() => setRunState(dir, to)), `${from} -> ${to}`).toBe('INVALID_TRANSITION');
      expect(readJson<{ status: string }>(path.join(dir, 'state.json'))!.status).toBe(from);
    }
  }
});

test('MODE_PLANS arrays are frozen', () => {
  for (const plan of Object.values(MODE_PLANS)) expect(Object.isFrozen(plan)).toBe(true);
  expect(() => (MODE_PLANS.prepare as string[]).push('x')).toThrow();
});

test('stopPhase validates the transition before writing the phase status', () => {
  const run = mkFullRun('PAUSED');
  expect(code(() => stopPhase(run, '02_analyze', 'NEED_USER', ['x']))).toBe('INVALID_TRANSITION');
  const s = readJson<any>(path.join(run.dir, 'state.json'))!;
  expect(s.phases['02_analyze']).toBeUndefined();
  expect(s.status).toBe('PAUSED');
});

test('RUN_NOT_FOUND from a missing state.json names the run, not the absolute path', () => {
  const dir = path.join(tmp, 'runs', 'p1', 'ghost');
  fs.mkdirSync(dir, { recursive: true });
  let msg = '';
  try {
    setRunState(dir, 'RUNNING');
  } catch (e) {
    msg = (e as Error).message;
  }
  expect(msg).toContain('ghost');
  expect(msg).not.toContain(tmp);
});

test('loadRun: missing task-profile, missing profile, unreadable profile', () => {
  const dir = mkRun('RUNNING');
  expect(code(() => loadRun('r1'))).toBe('RUN_NOT_FOUND');
  const ref = path.join(tmp, 'projects', 'p1', 'project-profile.json');
  writeJsonAtomic(path.join(dir, 'task-profile.json'), { run_id: 'r1', project_id: 'p1', project_profile_ref: ref });
  expect(code(() => loadRun('r1'))).toBe('PROFILE_NOT_FOUND');
  writeJsonAtomic(ref, { nonsense: true });
  expect(code(() => loadRun('r1'))).toBe('PROFILE_UNREADABLE');
});

test('PAUSED -> PREPARED throws INVALID_TRANSITION; unknown INVALID_STATE; same-state ok', () => {
  const dir = mkRun('PAUSED');
  expect(code(() => setRunState(dir, 'PREPARED'))).toBe('INVALID_TRANSITION');
  expect(code(() => setRunState(dir, 'NOPE' as never))).toBe('INVALID_STATE');
  expect(code(() => setRunState(dir, 'PAUSED'))).toBeUndefined();
  const t = mkRun('CANCELLED', 'p1', 'r2');
  expect(code(() => setRunState(t, 'CANCELLED'))).toBeUndefined();
});

test('setRunState records reason, phase, event', () => {
  const dir = mkRun('PLANNED');
  setRunState(dir, 'RUNNING', 'go', '01_acquire');
  const s = readJson<Record<string, string>>(path.join(dir, 'state.json'))!;
  expect(s.reason).toBe('go');
  expect(s.current_phase).toBe('01_acquire');
  expect(fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8')).toContain('"type":"state"');
});

test('setPhaseStatus writes phase entry and event, leaves status', () => {
  const dir = mkRun('RUNNING');
  setPhaseStatus(dir, '00_preflight', 'PASS', 'ok');
  const s = readJson<any>(path.join(dir, 'state.json'))!;
  expect(s.phases['00_preflight'].status).toBe('PASS');
  expect(s.phases['00_preflight'].detail).toBe('ok');
  expect(s.status).toBe('RUNNING');
  expect(fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8')).toContain('"type":"phase"');
});

test('nextPhase skips PASS and SKIPPED', () => {
  const st: any = { phases: { a: { status: 'PASS' }, b: { status: 'SKIPPED' }, c: { status: 'FAIL' } } };
  expect(nextPhase(st, ['a', 'b', 'c', 'd'])).toBe('c');
  st.phases.c.status = 'PASS';
  expect(nextPhase(st, ['a', 'b', 'c', 'd'])).toBe('d');
  st.phases.d = { status: 'PASS' };
  expect(nextPhase(st, ['a', 'b', 'c', 'd'])).toBe('');
});

test('stopPhase NEED_USER sets state and phase to WAITING_USER (T13c)', () => {
  const run = mkFullRun('RUNNING');
  const r = stopPhase(run, '02_analyze', 'NEED_USER', ['need a', 'need b']);
  expect(r.status).toBe('NEED_USER');
  expect(r.phase).toBe('02_analyze');
  expect(r.reasons).toEqual(['need a', 'need b']);
  expect(r.resume).toBe('shipyard-oss resume-check --run-id r1 --apply');
  const s = readJson<any>(path.join(run.dir, 'state.json'))!;
  expect(s.status).toBe('WAITING_USER');
  expect(s.reason).toBe('need a; need b');
  expect(s.phases['02_analyze'].status).toBe('WAITING_USER');
  const r2 = stopPhase(loadRun('r1'), '02_analyze', 'BLOCKED', ['x']);
  expect(r2.status).toBe('BLOCKED');
  expect(readJson<any>(path.join(run.dir, 'state.json'))!.status).toBe('BLOCKED');
});

test('loadRun errors, saveTask, assertNotTerminal', () => {
  expect(code(() => loadRun('nope'))).toBe('RUN_NOT_FOUND');
  mkRun('RUNNING', 'p1', 'dup');
  mkRun('RUNNING', 'p2', 'dup');
  expect(code(() => loadRun('dup'))).toBe('RUN_AMBIGUOUS');
  expect(code(() => loadRun('../x'))).toBe('INVALID_ARGUMENT');
  const run = mkFullRun('RUNNING');
  run.task.goal = 'changed';
  saveTask(run);
  expect(loadRun('r1').task.goal).toBe('changed');
  expect(code(() => assertNotTerminal(run))).toBeUndefined();
  run.state.status = 'CANCELLED';
  expect(code(() => assertNotTerminal(run))).toBe('RUN_CLOSED');
});

test('profile schemas', () => {
  const p = ProjectProfile.parse(minimalProfile());
  expect(p.testing.evidence_max_age_hours).toBe(72);
  expect(p.testing.require_browser_smoke).toBe(true);
  const rc = RepoConfig.parse({ commands: {} });
  expect(rc.commands.test).toBeUndefined();
  expect(RepoConfig.parse({ commands: { test: 'x' }, pr_fields: {} }).pr_fields!.section).toEqual(['Deployment', '部署']);
});

test('SUPERSEDED is terminal and reachable only from RECOVERY_PLAN_READY', () => {
  expect(TERMINAL).toContain('SUPERSEDED');
  expect(STATES).toContain('SUPERSEDED');
  expect(() => assertTransition('RECOVERY_PLAN_READY', 'SUPERSEDED')).not.toThrow();
  expect(code(() => assertTransition('VERIFIED', 'SUPERSEDED'))).toBe('INVALID_TRANSITION');
  expect(TRANSITIONS.SUPERSEDED).toEqual([]);
});
