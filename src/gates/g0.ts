import { doctorChecks, type DoctorCheck } from '../commands/doctor.js';
import { sha256File } from '../core/hash.js';
import type { Run } from '../core/run.js';
import { t } from '../i18n/index.js';
import { loadProfile } from '../project/profile.js';
import { getReadiness } from '../project/readiness.js';

export interface G0Evaluation {
  status: 'PASS' | 'NEED_USER' | 'BLOCKED';
  reasons: string[];
  checks: DoctorCheck[];
  doctorStatus: 'PASS' | 'BLOCKED';
}

/** G0: doctor FAILs, then profile approved and unchanged, then readiness (blocks before needs). */
export function evaluateG0(run: Run): G0Evaluation {
  const checks = doctorChecks();
  const reasons: string[] = [];
  for (const c of checks) if (c.status === 'FAIL') reasons.push(`${c.id}: ${c.detail}`);
  const doctorStatus = reasons.length > 0 ? 'BLOCKED' : 'PASS';

  const profile = loadProfile(run.task.project_id);
  if (profile?.status !== 'APPROVED') reasons.push(t('analyze.g0ProfileNotApproved'));
  if (sha256File(run.task.project_profile_ref) !== run.task.project_profile_sha256) {
    reasons.push(t('analyze.g0ProfileChanged'));
  }

  const { need, block } = getReadiness(run.task.project_id, run.task.mode);
  reasons.push(...block, ...need);

  const status = reasons.length === 0 ? 'PASS' : need.length > 0 && reasons.length === need.length ? 'NEED_USER' : 'BLOCKED';
  return { status, reasons, checks, doctorStatus };
}
