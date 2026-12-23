import fs from 'node:fs';
import path from 'node:path';
import { gateValid, saveGate, type GateName } from '../core/gates.js';
import { git } from '../core/git.js';
import { sha256File } from '../core/hash.js';
import { listLocks, runLocks } from '../core/locks.js';
import { assertSafeToken, protectText } from '../core/redact.js';
import { currentLocale, reason, t } from '../i18n/index.js';
import { ENGINE_VERSION, fail, type Args, type CommandDef } from '../core/result.js';
import { assertNotTerminal, loadRun, runPlan, scanRuns, type Run, type TaskProfile } from '../core/run.js';
import {
  MODE_GOAL,
  MODE_PLANS,
  PRODUCTION_OPEN,
  TERMINAL,
  assertTransition,
  nextPhase,
  setPhaseStatus,
  setRunState,
  stopPhase,
} from '../core/state.js';
import { appendEvent, deploymentsDir, newRunId, projectDir, readJson, runsDir, writeJsonAtomic } from '../core/store.js';
import { evaluateG0 } from '../gates/g0.js';
import '../project/baseline.js';
import { loadProfile, profilePath } from '../project/profile.js';
import { MODES, type Mode } from '../project/readiness.js';
import { doctorCommand } from './doctor.js';
import { releaseRunLocks, releaseRunResources } from '../run/resources.js';
import { deployNeeds, runNextPhase } from '../deploy/next.js';
import { releaseTarget } from '../deploy/reservation.js';

const now = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

function optStr(a: Args, k: string): string | undefined {
  const v = a[k];
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || v === '') fail('INVALID_ARGUMENT', t('project.argNeedsValue', { name: k }));
  return v;
}

function optToken(a: Args, k: string): string | undefined {
  const v = optStr(a, k);
  if (v !== undefined) assertSafeToken(v, `--${k}`);
  return v;
}

function reqToken(a: Args, k: string): string {
  const v = optToken(a, k);
  if (!v) fail('INVALID_ARGUMENT', t('core.argRequired', { name: k }));
  return v;
}

function oneOf<T extends string>(v: string | undefined, allowed: readonly T[], name: string): T | undefined {
  if (v !== undefined && !(allowed as readonly string[]).includes(v)) {
    fail('INVALID_ARGUMENT', t('analyze.argOneOf', { name, allowed: allowed.join(', ') }));
  }
  return v as T | undefined;
}

const isTerminal = (s: string): boolean => (TERMINAL as readonly string[]).includes(s);

// ---------------------------------------------------------------- new

const RISKS = ['pending', 'low', 'medium', 'high'] as const;
const DEPTHS = ['light', 'full'] as const;
const INTENTS = ['plan', 'execute'] as const;
const NEEDS_TARGET: readonly Mode[] = ['deploy', 'full', 'recover'];
const SUBFOLDERS = ['scope', 'testing', 'browser', 'evidence/gates', 'evidence/browser', 'approvals', 'artifacts', 'delivery'];

/** G5 and FINAL belong to phase 06 (deploy-prep, final-gate); the post-deployment gates come with M3b. */
function requiredGates(phases: readonly string[], reuse: boolean): string[] {
  return [
    'G0',
    'G1',
    ...(phases.includes('04_test') || reuse ? ['G2', 'G3'] : []),
    ...(phases.includes('05_package') ? ['G4'] : []),
    ...(phases.includes('06_deploy_prepare') ? ['G5', 'FINAL'] : []),
  ];
}

export const newCommand: CommandDef = {
  name: 'new',
  tier: 'system',
  options: {
    'project-id': { type: 'string' },
    mode: { type: 'string' },
    intent: { type: 'string' },
    goal: { type: 'string' },
    risk: { type: 'string' },
    depth: { type: 'string' },
    'target-id': { type: 'string' },
    'reuse-test-from-run': { type: 'string' },
  },
  run: async (a) => {
    const projectId = reqToken(a, 'project-id');
    const mode = oneOf(optStr(a, 'mode'), MODES, 'mode');
    if (!mode) fail('INVALID_ARGUMENT', t('core.argRequired', { name: 'mode' }));
    const intent = oneOf(optStr(a, 'intent'), INTENTS, 'intent') ?? 'execute';
    const risk = oneOf(optStr(a, 'risk'), RISKS, 'risk') ?? 'pending';
    const depth = oneOf(optStr(a, 'depth'), DEPTHS, 'depth') ?? 'light';
    const targetId = optToken(a, 'target-id');
    const reuse = optToken(a, 'reuse-test-from-run');
    if (NEEDS_TARGET.includes(mode) && !targetId) fail('MISSING_ARGUMENT', t('analyze.targetIdRequired', { mode }));

    const profile = loadProfile(projectId);
    if (!profile) {
      return {
        command: 'new',
        status: 'NEED_USER',
        needs: [t('analyze.projectNotRegistered', { projectId })],
      };
    }
    if (profile.status !== 'APPROVED') {
      return {
        command: 'new',
        status: 'BLOCKED',
        reasons: ['PROFILE_NOT_APPROVED'],
        needs: [t('analyze.profileNotApprovedNeeds', { projectId, status: profile.status })],
      };
    }

    let phases: string[] = [...MODE_PLANS[mode]];
    if (mode === 'package' && reuse) phases = phases.filter((p) => p !== '03_prepare_env' && p !== '04_test');
    const runId = newRunId();
    const dir = path.join(runsDir(), projectId, runId);
    for (const sub of SUBFOLDERS) fs.mkdirSync(path.join(dir, ...sub.split('/')), { recursive: true });

    const task: TaskProfile = {
      run_id: runId,
      schema_version: '1.0',
      created_at: now(),
      shipyard_version: ENGINE_VERSION,
      intent,
      mode,
      goal: protectText(optStr(a, 'goal') ?? ''),
      goal_state: MODE_GOAL[mode],
      project_id: projectId,
      stack: profile.preset ?? '',
      project_profile_ref: profilePath(projectId),
      project_profile_sha256: sha256File(profilePath(projectId)),
      source: { repo_url: profile.platform.repo_url, branch: profile.platform.branch },
      baseline_sha: null,
      target_sha: null,
      scope_hash: null,
      delivery_scope: null,
      testing_scope: null,
      excluded_scope: { not_tested: [], not_delivered: [] },
      environment_name: profile.testing.environment_name,
      deployment_target_id: targetId ?? null,
      risk,
      test_depth: depth,
      db_change: null,
      config_change: null,
      required_gates: requiredGates(phases, Boolean(reuse)),
      human_actions: [],
      plan_revision: 1,
      reuse_test_from_run: reuse ?? null,
      browser:
        phases.includes('04_test') || phases.includes('05_package')
          ? {
              engine: 'playwright',
              mode: 'headed',
              slow_mo_ms: 300,
              login_mode: 'manual',
              screenshot: 'off',
              video: 'off',
              trace: 'off',
              evidence_required: true,
              visible_required: true,
            }
          : null,
      locale: currentLocale(),
      repo_config_sha256: profile.repo_config_sha256,
    };
    writeJsonAtomic(path.join(dir, 'task-profile.json'), task);
    writeJsonAtomic(path.join(dir, 'workflow-plan.json'), { run_id: runId, mode, phases, plan_revision: 1, created_at: now() });
    writeJsonAtomic(path.join(dir, 'state.json'), {
      run_id: runId,
      project_id: projectId,
      schema_version: '1.0',
      status: 'PLANNED',
      current_phase: phases[0],
      reason: '',
      phases: {},
      created_at: now(),
      updated_at: now(),
    });
    appendEvent(dir, 'created', { mode, intent });
    const summary = t('analyze.runSummary', { runId, projectId, mode: mode.toUpperCase(), risk, depth, phases: phases.join('/') });
    return { command: 'new', status: 'DONE', run_id: runId, run_dir: dir, summary, phases };
  },
};

// ---------------------------------------------------------------- status

export const statusCommand: CommandDef = {
  name: 'status',
  tier: 'readonly',
  options: { 'run-id': { type: 'string' } },
  run: async (a) => {
    const runId = optToken(a, 'run-id');
    if (runId) {
      const run = loadRun(runId);
      return {
        command: 'status',
        status: 'DONE',
        run_id: runId,
        state: run.state.status,
        reason: run.state.reason,
        mode: run.task.mode,
        target_sha: run.task.target_sha,
        baseline_sha: run.task.baseline_sha,
        next_phase: runNextPhase(run),
        phases: run.state.phases,
        needs: deployNeeds(run),
        locks: runLocks(runId).map((l) => l.resource),
      };
    }
    const rows = scanRuns().map(({ dir: _dir, ...r }) => r);
    return {
      command: 'status',
      status: 'DONE',
      open_runs: rows.filter((r) => !isTerminal(r.state)),
      closed_runs: rows.filter((r) => isTerminal(r.state)).slice(0, 10),
    };
  },
};

// ---------------------------------------------------------------- preflight (G0)

export const preflightCommand: CommandDef = {
  name: 'preflight',
  tier: 'system',
  options: { 'run-id': { type: 'string' } },
  run: async (a) => {
    const run = loadRun(reqToken(a, 'run-id'));
    assertNotTerminal(run);
    assertTransition(run.state.status, 'RUNNING');
    // Evaluate before touching the state: an exception leaves a G0 FAIL record and a consistent run.
    let g0: ReturnType<typeof evaluateG0>;
    try {
      g0 = evaluateG0(run);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      saveGate(run, 'G0', 'FAIL', [reason('G0_EVALUATION_FAILED', 'analyze.g0EvaluationFailed', { msg })]);
      throw e;
    }
    setRunState(run.dir, 'RUNNING', 'preflight', '00_preflight');
    saveGate(run, 'G0', g0.status, g0.reasons, { doctor_status: g0.doctorStatus });
    if (g0.status === 'PASS') {
      setPhaseStatus(run.dir, '00_preflight', 'PASS');
      return { command: 'preflight', status: 'PASS', reasons: [], checks: g0.checks };
    }
    return { ...stopPhase(run, '00_preflight', g0.status, g0.reasons, 'preflight'), checks: g0.checks };
  },
};

// ---------------------------------------------------------------- resume-check

const GATES: GateName[] = ['G0', 'G1', 'G2', 'G3', 'G4', 'G5', 'FINAL'];
const RESUMABLE = ['PAUSED', 'WAITING_USER', 'BLOCKED'];

function resumeIssues(run: Run): string[] {
  const task = run.task;
  const issues: string[] = [];
  if (run.state.schema_version !== '1.0') issues.push(`STATE_SCHEMA: ${run.state.schema_version}`);
  if (sha256File(task.project_profile_ref) !== task.project_profile_sha256) {
    issues.push(reason('PROFILE_CHANGED', 'analyze.resumeProfileChanged'));
  }
  if (task.shipyard_version !== ENGINE_VERSION) issues.push(reason('VERSION_CHANGED', 'analyze.resumeVersionChanged', { version: task.shipyard_version }));
  const src = path.join(run.dir, 'source');
  if (task.target_sha && fs.existsSync(path.join(src, '.git'))) {
    if (git(['rev-parse', 'HEAD'], src).out[0] !== task.target_sha) {
      issues.push(reason('SOURCE_MOVED', 'analyze.resumeSourceMoved'));
    }
    if (git(['status', '--porcelain'], src).out.length > 0) issues.push(reason('SOURCE_DIRTY', 'analyze.resumeSourceDirty'));
  }
  const envLock = listLocks().find((l) => l.resource === `env-${task.environment_name}`);
  if (envLock && envLock.run_id !== task.run_id && fs.existsSync(path.join(run.dir, 'evidence', 'gates', 'G2.json'))) {
    issues.push(reason('ENV_TAKEN', 'analyze.resumeEnvTaken', { runId: envLock.run_id }));
  }
  return issues;
}

export const resumeCheckCommand: CommandDef = {
  name: 'resume-check',
  tier: 'system',
  options: { 'run-id': { type: 'string' }, apply: { type: 'boolean' } },
  run: async (a) => {
    const run = loadRun(reqToken(a, 'run-id'));
    assertNotTerminal(run);
    const issues = resumeIssues(run);
    const gates: Record<string, string> = {};
    for (const g of GATES) {
      if (!fs.existsSync(path.join(run.dir, 'evidence', 'gates', `${g}.json`))) continue;
      const v = gateValid(run, g);
      gates[g] = v.valid ? 'valid' : v.reason;
    }
    const status = issues.length === 0 ? 'PASS' : 'BLOCKED';
    if (a.apply === true && status === 'PASS' && RESUMABLE.includes(run.state.status)) {
      setRunState(run.dir, 'RUNNING', t('analyze.resumed'), nextPhase(run.state, runPlan(run)));
    }
    const fresh = loadRun(run.task.run_id);
    return {
      command: 'resume-check',
      status,
      run_id: run.task.run_id,
      state: fresh.state.status,
      issues,
      gates,
      next_phase: runNextPhase(fresh),
      needs: deployNeeds(fresh),
      note: t('analyze.resumeNote'),
    };
  },
};

// ---------------------------------------------------------------- pause / cancel

export const pauseCommand: CommandDef = {
  name: 'pause',
  tier: 'system',
  options: { 'run-id': { type: 'string' }, reason: { type: 'string' } },
  run: async (a) => {
    const run = loadRun(reqToken(a, 'run-id'));
    assertNotTerminal(run);
    assertTransition(run.state.status, 'PAUSED');
    const res = await releaseRunResources(run);
    const released = releaseRunLocks(run.task.run_id, true, res.site === 'changed');
    setRunState(run.dir, 'PAUSED', optStr(a, 'reason') ?? t('analyze.pausedByUser'));
    return { command: 'pause', status: 'DONE', released, ...res, kept: t('analyze.pauseKept') };
  },
};

export const cancelCommand: CommandDef = {
  name: 'cancel',
  tier: 'system',
  options: { 'run-id': { type: 'string' }, reason: { type: 'string' } },
  run: async (a) => {
    const run = loadRun(reqToken(a, 'run-id'));
    assertNotTerminal(run);
    if (PRODUCTION_OPEN.includes(run.state.status)) {
      fail('CANNOT_CANCEL', t('analyze.cannotCancel'));
    }
    assertTransition(run.state.status, 'CANCELLED');
    const res = await releaseRunResources(run);
    const released = releaseRunLocks(run.task.run_id, false, res.site === 'changed');
    const target = run.task.deployment_target_id;
    const warnings: string[] = [];
    try {
      if (target && releaseTarget(run.task.project_id, target, run.task.run_id, 'cancelled')) released.push('target-reservation');
    } catch (e) {
      // The run is cancelled anyway; the person removes the reservation by hand.
      const line = String((e as Error)?.message ?? e).split('\n')[0]!.slice(0, 160);
      appendEvent(run.dir, 'target-release-failed', { target, error: protectText(line) });
      warnings.push(reason('TARGET_RELEASE_FAILED', 'analyze.targetReleaseFailed', { target: target ?? '', project: run.task.project_id }));
    }
    setRunState(run.dir, 'CANCELLED', optStr(a, 'reason') ?? t('analyze.cancelledByUser'));
    return { command: 'cancel', status: 'DONE', released, ...res, kept: t('analyze.cancelKept'), ...(warnings.length > 0 ? { warnings } : {}) };
  },
};

// ---------------------------------------------------------------- retention

const REBUILDABLE = ['source', 'artifacts/staging', 'artifacts/publish', 'artifacts/site', 'artifacts/verify', 'testing/runtime', 'browser/*/profile'];
const sessionNames = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) : []);
const DAY_MS = 24 * 3600 * 1000;

export const retentionCommand: CommandDef = {
  name: 'retention',
  tier: 'system',
  options: { 'older-than-days': { type: 'string' }, apply: { type: 'boolean' } },
  run: async (a) => {
    const raw = optStr(a, 'older-than-days') ?? '30';
    if (!/^\d+$/.test(raw)) fail('INVALID_ARGUMENT', t('analyze.olderThanDays'));
    const days = Number(raw);
    const apply = a.apply === true;
    const cutoff = Date.now() - days * DAY_MS;
    const items: { run_id: string; path: string }[] = [];
    const rows = scanRuns()
      .filter((r) => isTerminal(r.state) && Date.parse(r.updated_at) <= cutoff)
      .sort((x, y) => (x.dir < y.dir ? -1 : 1));
    for (const r of rows) {
      for (const rel of REBUILDABLE) {
        // `*` stands for one session folder name.
        const parts = rel.split('/');
        const star = parts.indexOf('*');
        const variants = star < 0 ? [parts] : sessionNames(path.join(r.dir, ...parts.slice(0, star))).map((n) => [...parts.slice(0, star), n, ...parts.slice(star + 1)]);
        for (const v of variants) {
          const p = path.join(r.dir, ...v);
          if (fs.existsSync(p)) items.push({ run_id: r.run_id, path: p });
        }
      }
    }
    if (apply) {
      for (const i of items) {
        try {
          fs.rmSync(i.path, { recursive: true, force: true });
        } catch {
          /* a folder in use stays for the next retention run */
        }
      }
    }
    return {
      command: 'retention',
      status: 'DONE',
      applied: apply,
      older_than_days: days,
      items,
      never_deleted: 'evidence/, approvals/, events.jsonl, deployments/',
    };
  },
};

// ---------------------------------------------------------------- history

function lastLines(file: string, n: number): unknown[] {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out: unknown[] = [];
  for (const line of text.split(/\r?\n/).filter((l) => l.trim() !== '').slice(-n)) {
    try {
      out.push(JSON.parse(line));
    } catch {
      /* skip a damaged line */
    }
  }
  return out;
}

export const historyCommand: CommandDef = {
  name: 'history',
  tier: 'readonly',
  options: { 'project-id': { type: 'string' }, 'target-id': { type: 'string' } },
  run: async (a) => {
    const projectId = reqToken(a, 'project-id');
    const only = optToken(a, 'target-id');
    const root = path.join(deploymentsDir(), projectId);
    let targets: string[] = [];
    if (only) targets = [only];
    else {
      try {
        targets = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
      } catch {
        /* no deployments yet */
      }
    }
    return {
      command: 'history',
      status: 'DONE',
      project_id: projectId,
      targets: targets.map((t) => ({
        target_id: t,
        current: readJson(path.join(root, t, 'current.json')),
        pending: readJson(path.join(root, t, 'pending.json')),
        recent: lastLines(path.join(root, t, 'history.jsonl'), 20),
      })),
      confirmed_scopes: lastLines(path.join(projectDir(projectId), 'scope-history.jsonl'), 20),
    };
  },
};

export const runCommands: CommandDef[] = [
  newCommand,
  statusCommand,
  preflightCommand,
  doctorCommand,
  resumeCheckCommand,
  pauseCommand,
  cancelCommand,
  retentionCommand,
  historyCommand,
];
