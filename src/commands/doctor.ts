import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { listLocks } from '../core/locks.js';
import { assertSafeToken, protectText } from '../core/redact.js';
import { ENGINE_VERSION, fail, type CommandDef, type Result } from '../core/result.js';
import { scanRuns } from '../core/run.js';
import { TERMINAL } from '../core/state.js';
import { shipyardHome } from '../core/store.js';
import { reason, t } from '../i18n/index.js';
import { defaultHome } from '../host/claude.js';
import { HOSTS } from '../host/index.js';
import { loadProfile } from '../project/profile.js';

export interface DoctorCheck {
  id: string;
  status: 'OK' | 'WARN' | 'FAIL';
  detail: string;
}

const check = (id: string, status: DoctorCheck['status'], detail: string): DoctorCheck => ({
  id,
  status,
  detail: protectText(detail),
});

/**
 * Checks that depend on the host machine (Claude Code setup, browser install) register here (Task 20).
 * Each one returns its own checks; they are appended after the built-in ones.
 */
export const hostChecks: Array<() => DoctorCheck[]> = [
  () =>
    HOSTS.filter((h) => h.detected(defaultHome())).flatMap((h) =>
      h.checks(defaultHome()).map((c) => check(c.id, c.status === 'PASS' ? 'OK' : 'WARN', c.detail)),
    ),
];

function nodeCheck(): DoctorCheck {
  const major = Number(process.versions.node.split('.')[0]);
  return major >= 20
    ? check('node', 'OK', t('doctor.nodeOk', { version: process.versions.node }))
    : check('node', 'FAIL', t('doctor.nodeOld', { version: process.versions.node }));
}

function gitCheck(): DoctorCheck {
  const r = spawnSync('git', ['--version'], { encoding: 'utf8' });
  if (r.error || r.status !== 0) return check('git', 'FAIL', t('doctor.gitMissing'));
  return check('git', 'OK', (r.stdout ?? '').trim());
}

/** GitLab previews use `git merge-tree --write-tree`, which exists from git 2.38. */
function mergeTreeCheck(): DoctorCheck {
  const r = spawnSync('git', ['--version'], { encoding: 'utf8' });
  const text = r.error || r.status !== 0 ? '' : (r.stdout ?? '').trim();
  const m = /(\d+)\.(\d+)/.exec(text);
  const ok = m !== null && (Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 38));
  return ok
    ? check('git-merge-tree', 'OK', t('doctor.mergeTreeOk', { version: text }))
    : check('git-merge-tree', 'WARN', t('doctor.mergeTreeOld', { version: text || 'git' }));
}

function runtimeCheck(): DoctorCheck {
  const home = shipyardHome();
  const probe = path.join(home, `.probe-${randomBytes(8).toString('hex')}`);
  try {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(probe, 'x');
    fs.rmSync(probe, { force: true });
    return check('runtime', 'OK', t('doctor.runtimeOk', { home }));
  } catch {
    fs.rmSync(probe, { force: true });
    return check('runtime', 'FAIL', t('doctor.runtimeNotWritable', { home }));
  }
}

/** Until the integrity manifest exists (Task 21) the install cannot be verified. */
function integrityCheck(): DoctorCheck {
  return check('integrity', 'WARN', reason('INTEGRITY_MANIFEST_MISSING', 'doctor.integrityMissing'));
}

function lockChecks(): DoctorCheck[] {
  const states = new Map(scanRuns().map((r) => [r.run_id, r.state]));
  return listLocks().map((l) => {
    const state = states.get(l.run_id) ?? 'MISSING';
    const stale = state === 'MISSING' || (TERMINAL as readonly string[]).includes(state);
    return stale
      ? check(`lock:${l.resource}`, 'WARN', t('doctor.lockStale', { owner: l.run_id, state }))
      : check(`lock:${l.resource}`, 'OK', t('doctor.lockOk', { owner: l.run_id, state }));
  });
}

function profileCheck(projectId: string): DoctorCheck {
  try {
    const p = loadProfile(projectId);
    if (!p) return check('project-profile', 'FAIL', t('doctor.profileMissing', { id: projectId }));
    return p.status === 'APPROVED'
      ? check('project-profile', 'OK', t('doctor.profileApproved', { id: projectId }))
      : check('project-profile', 'FAIL', t('doctor.profileStatus', { status: p.status }));
  } catch (e) {
    return check('project-profile', 'FAIL', e instanceof Error ? e.message : String(e));
  }
}

export function doctorChecks(projectId?: string): DoctorCheck[] {
  const checks = [nodeCheck(), gitCheck(), mergeTreeCheck(), runtimeCheck(), integrityCheck(), ...lockChecks()];
  if (projectId) checks.push(profileCheck(projectId));
  for (const h of hostChecks) checks.push(...h());
  return checks;
}

export function doctorResult(projectId?: string): Result {
  const checks = doctorChecks(projectId);
  return {
    command: 'doctor',
    status: checks.some((c) => c.status === 'FAIL') ? 'BLOCKED' : 'PASS',
    shipyard_version: ENGINE_VERSION,
    runtime_root: shipyardHome(),
    checks,
  };
}

export const doctorCommand: CommandDef = {
  name: 'doctor',
  tier: 'readonly',
  options: { 'project-id': { type: 'string' } },
  run: async (a) => {
    const id = a['project-id'];
    if (id !== undefined) {
      if (typeof id !== 'string') fail('INVALID_ARGUMENT', t('project.argNeedsValue', { name: 'project-id' }));
      assertSafeToken(id, '--project-id');
    }
    return doctorResult(id);
  },
};
