import path from 'node:path';
import { t } from '../i18n/index.js';
import { protectText } from './redact.js';
import { fail, type Result } from './result.js';
import { appendEvent, readJson, writeJsonAtomic } from './store.js';
import type { Run } from './run.js';

export const STATES = [
  'PLANNED', 'RUNNING', 'WAITING_USER', 'BLOCKED', 'PAUSED', 'CANCELLED', 'PREPARED', 'TEST_PASSED',
  'PACKAGE_VERIFIED', 'READY_FOR_DEPLOYMENT', 'DEPLOYED_PENDING_VERIFY', 'DEPLOYMENT_VERIFIED',
  'RECOVERY_REQUIRED', 'RECOVERY_PLAN_READY', 'ROLLED_BACK_VERIFIED', 'UNKNOWN', 'WAITING_FOLLOW_UP',
  'VERIFIED', 'RECOVERY_FAILED', 'SUPERSEDED',
] as const;
export type State = (typeof STATES)[number];

export const TERMINAL: readonly State[] = ['CANCELLED', 'DEPLOYMENT_VERIFIED', 'ROLLED_BACK_VERIFIED', 'SUPERSEDED'];
export const PRODUCTION_OPEN: readonly State[] = [
  'DEPLOYED_PENDING_VERIFY', 'WAITING_FOLLOW_UP', 'VERIFIED', 'UNKNOWN',
  'RECOVERY_REQUIRED', 'RECOVERY_PLAN_READY', 'RECOVERY_FAILED',
];

export const TRANSITIONS: Record<State, readonly State[]> = {
  PLANNED: ['RUNNING', 'WAITING_USER', 'BLOCKED', 'PAUSED', 'CANCELLED'],
  RUNNING: [
    'RUNNING', 'WAITING_USER', 'BLOCKED', 'PAUSED', 'CANCELLED', 'PREPARED', 'TEST_PASSED',
    'PACKAGE_VERIFIED', 'READY_FOR_DEPLOYMENT', 'RECOVERY_PLAN_READY',
  ],
  WAITING_USER: ['RUNNING', 'BLOCKED', 'PAUSED', 'CANCELLED'],
  BLOCKED: ['RUNNING', 'WAITING_USER', 'PAUSED', 'CANCELLED'],
  PAUSED: ['RUNNING', 'CANCELLED'],
  PREPARED: ['RUNNING', 'PAUSED', 'CANCELLED', 'BLOCKED'],
  TEST_PASSED: ['RUNNING', 'PAUSED', 'CANCELLED', 'BLOCKED'],
  PACKAGE_VERIFIED: ['RUNNING', 'PAUSED', 'CANCELLED', 'BLOCKED'],
  READY_FOR_DEPLOYMENT: [
    'DEPLOYED_PENDING_VERIFY', 'RECOVERY_REQUIRED', 'UNKNOWN', 'RUNNING', 'BLOCKED', 'PAUSED', 'CANCELLED',
  ],
  DEPLOYED_PENDING_VERIFY: ['VERIFIED', 'WAITING_FOLLOW_UP', 'RECOVERY_REQUIRED'],
  WAITING_FOLLOW_UP: ['VERIFIED', 'RECOVERY_REQUIRED'],
  VERIFIED: ['DEPLOYMENT_VERIFIED', 'RECOVERY_REQUIRED'],
  UNKNOWN: ['DEPLOYED_PENDING_VERIFY', 'RECOVERY_REQUIRED'],
  RECOVERY_REQUIRED: ['RECOVERY_PLAN_READY'],
  RECOVERY_PLAN_READY: ['ROLLED_BACK_VERIFIED', 'RECOVERY_REQUIRED', 'RECOVERY_FAILED', 'SUPERSEDED'],
  RECOVERY_FAILED: ['RECOVERY_REQUIRED'],
  CANCELLED: [],
  DEPLOYMENT_VERIFIED: [],
  ROLLED_BACK_VERIFIED: [],
  SUPERSEDED: [],
};

export const PHASES = [
  '00_preflight', '01_acquire', '02_analyze', '03_prepare_env', '04_test', '05_package',
  '06_deploy_prepare', '07_human_deploy', '08_verify', '09_finalize', '09_recover',
] as const;

export type PhaseStatus =
  | 'PENDING' | 'RUNNING' | 'PASS' | 'FAIL' | 'BLOCKED' | 'WAITING_USER' | 'SKIPPED' | 'STALE';

export type Mode = 'prepare' | 'test' | 'package' | 'deploy' | 'full' | 'recover';

const P3: readonly string[] = Object.freeze(['00_preflight', '01_acquire', '02_analyze']);
const P4: readonly string[] = Object.freeze([...P3, '03_prepare_env', '04_test']);
const P5: readonly string[] = Object.freeze([...P4, '05_package']);
const P9: readonly string[] = Object.freeze([...P5, '06_deploy_prepare', '07_human_deploy', '08_verify', '09_finalize']);
/** `package` mode drops 03/04 when reusing an earlier test run; the caller filters. */
export const MODE_PLANS: Readonly<Record<Mode, readonly string[]>> = Object.freeze({
  prepare: P3,
  test: P4,
  package: P5,
  deploy: P9,
  full: P9,
  recover: Object.freeze(['00_preflight', '09_recover']),
});

export const MODE_GOAL: Record<Mode, State> = {
  prepare: 'PREPARED',
  test: 'TEST_PASSED',
  package: 'PACKAGE_VERIFIED',
  deploy: 'DEPLOYMENT_VERIFIED',
  full: 'DEPLOYMENT_VERIFIED',
  recover: 'ROLLED_BACK_VERIFIED',
};

export interface PhaseEntry {
  status: PhaseStatus;
  detail: string;
  at: string;
}

export interface RunState {
  run_id: string;
  project_id: string;
  schema_version: string;
  status: State;
  current_phase: string;
  reason: string;
  phases: Record<string, PhaseEntry>;
  created_at: string;
  updated_at: string;
}

const now = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

function readState(runDir: string): RunState {
  const s = readJson<RunState>(path.join(runDir, 'state.json'));
  if (!s) fail('RUN_NOT_FOUND', t('core.runStateMissing', { file: `${path.basename(runDir)}/state.json` }));
  return s;
}

export function assertTransition(from: State, to: State): void {
  if (!(STATES as readonly string[]).includes(to)) fail('INVALID_STATE', t('core.invalidState', { state: String(to) }));
  if (from !== to && !(TRANSITIONS[from] ?? []).includes(to)) fail('INVALID_TRANSITION', t('core.invalidTransition', { from, to }));
}

export function setRunState(runDir: string, to: State, reason = '', phase = ''): void {
  if (!(STATES as readonly string[]).includes(to)) fail('INVALID_STATE', t('core.invalidState', { state: String(to) }));
  const s = readState(runDir);
  const from = s.status;
  assertTransition(from, to);
  s.status = to;
  s.updated_at = now();
  if (phase) s.current_phase = phase;
  s.reason = protectText(reason);
  writeJsonAtomic(path.join(runDir, 'state.json'), s);
  appendEvent(runDir, 'state', { from, to, reason, phase });
}

export function setPhaseStatus(runDir: string, phase: string, status: PhaseStatus, detail = ''): void {
  const s = readState(runDir);
  const at = now();
  s.phases[phase] = { status, detail: protectText(detail), at };
  s.updated_at = at;
  writeJsonAtomic(path.join(runDir, 'state.json'), s);
  appendEvent(runDir, 'phase', { phase, status, detail });
}

export function nextPhase(state: Pick<RunState, 'phases'>, plan: readonly string[]): string {
  for (const p of plan) {
    const st = state.phases[p]?.status;
    if (st !== 'PASS' && st !== 'SKIPPED') return p;
  }
  return '';
}

export function stopPhase(
  run: Run,
  phase: string,
  status: 'NEED_USER' | 'BLOCKED',
  reasons: string[],
  command = 'stop-phase',
): Result {
  const mapped = status === 'NEED_USER' ? 'WAITING_USER' : 'BLOCKED';
  const joined = reasons.join('; ');
  assertTransition(readState(run.dir).status, mapped);
  setPhaseStatus(run.dir, phase, mapped, joined);
  setRunState(run.dir, mapped, joined, phase);
  run.state = readState(run.dir);
  return {
    command,
    status,
    phase,
    reasons: reasons.map(protectText),
    resume: `shipyard-oss resume-check --run-id ${run.task.run_id} --apply`,
  };
}
