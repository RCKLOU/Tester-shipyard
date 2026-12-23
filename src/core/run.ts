import fs from 'node:fs';
import path from 'node:path';
import { t, useRunLocale, type Locale } from '../i18n/index.js';
import { assertSafeToken } from './redact.js';
import { fail } from './result.js';
import { readJson, runsDir, writeJsonAtomic } from './store.js';
import { MODE_PLANS, TERMINAL, type Mode, type RunState, type State } from './state.js';
import { ProjectProfile } from '../project/profile.js';

export interface BrowserConfig {
  engine: 'playwright';
  mode: 'headed';
  slow_mo_ms: number;
  login_mode: 'manual';
  screenshot: 'off';
  video: 'off';
  trace: 'off';
  evidence_required: true;
  visible_required: true;
}

export interface TaskProfile {
  run_id: string;
  schema_version: string;
  created_at: string;
  shipyard_version: string;
  intent: 'plan' | 'execute';
  mode: Mode;
  goal: string;
  goal_state: State;
  project_id: string;
  stack: string;
  project_profile_ref: string;
  project_profile_sha256: string;
  source: { repo_url: string; branch: string };
  baseline_sha: string | null;
  target_sha: string | null;
  scope_hash: string | null;
  delivery_scope: { prs: unknown[]; unmapped_commits: number; files: number; commit_range: string } | null;
  testing_scope: { prs: unknown[]; unmapped_commits: number; commit_range: string } | null;
  excluded_scope: { not_tested: string[]; not_delivered: string[] };
  environment_name: string;
  deployment_target_id: string | null;
  risk: string;
  test_depth: 'light' | 'full';
  db_change: boolean | null;
  config_change: boolean | null;
  required_gates: string[];
  human_actions: string[];
  plan_revision: number;
  reuse_test_from_run: string | null;
  browser: BrowserConfig | null;
  repo_config_sha256: string | null;
  /** Fixed at `new`; a run made before i18n has none and reads as en. */
  locale?: Locale;
}

export interface Run {
  dir: string;
  task: TaskProfile;
  state: RunState;
  project: ProjectProfile;
}

export function loadRun(runId: string): Run {
  assertSafeToken(runId, 'RunId');
  const root = runsDir();
  let projects: string[] = [];
  try {
    projects = fs.readdirSync(root);
  } catch {
    /* no runs yet */
  }
  const hits = projects
    .sort()
    .map((p) => path.join(root, p, runId))
    .filter((d) => fs.existsSync(path.join(d, 'state.json')));
  if (hits.length === 0) fail('RUN_NOT_FOUND', t('core.runNotFound', { runId }));
  if (hits.length > 1) fail('RUN_AMBIGUOUS', t('core.runAmbiguous', { runId }));
  const dir = hits[0]!;
  const task = readJson<TaskProfile>(path.join(dir, 'task-profile.json'));
  const state = readJson<RunState>(path.join(dir, 'state.json'));
  if (!task || !state) fail('RUN_NOT_FOUND', t('core.runNotFound', { runId }));
  useRunLocale(task.locale);
  const raw = readJson<unknown>(task.project_profile_ref);
  if (raw === null) fail('PROFILE_NOT_FOUND', t('core.profileNotFound', { path: task.project_profile_ref }));
  const parsed = ProjectProfile.safeParse(raw);
  if (!parsed.success) fail('PROFILE_UNREADABLE', t('core.profileUnreadable', { path: task.project_profile_ref }));
  return { dir, task, state, project: parsed.data };
}

export function saveTask(run: Run): void {
  writeJsonAtomic(path.join(run.dir, 'task-profile.json'), run.task);
}

export function assertNotTerminal(run: Run): void {
  if (TERMINAL.includes(run.state.status)) fail('RUN_CLOSED', t('core.runClosed', { status: run.state.status }));
}

export interface RunRow {
  run_id: string;
  project_id: string;
  state: State;
  phase: string;
  updated_at: string;
  dir: string;
}

/** Every `runs/<project>/<run>/state.json`, newest `updated_at` first. Unreadable state files are skipped. */
export function scanRuns(): RunRow[] {
  const root = runsDir();
  const rows: RunRow[] = [];
  let projects: string[] = [];
  try {
    projects = fs.readdirSync(root);
  } catch {
    return rows;
  }
  for (const p of projects.sort()) {
    let runs: string[] = [];
    try {
      runs = fs.readdirSync(path.join(root, p));
    } catch {
      continue;
    }
    for (const r of runs.sort()) {
      const dir = path.join(root, p, r);
      let s: RunState | null = null;
      try {
        s = readJson<RunState>(path.join(dir, 'state.json'));
      } catch {
        /* a corrupt state.json must not hide every other run */
      }
      if (!s) continue;
      rows.push({ run_id: s.run_id, project_id: s.project_id, state: s.status, phase: s.current_phase, updated_at: s.updated_at, dir });
    }
  }
  return rows.sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : a.run_id < b.run_id ? -1 : 1));
}

/** Phases of the run's workflow plan (falls back to the mode plan when the file is missing). */
export function runPlan(run: Run): string[] {
  const plan = readJson<{ phases?: string[] }>(path.join(run.dir, 'workflow-plan.json'));
  return plan?.phases ?? [...MODE_PLANS[run.task.mode]];
}
