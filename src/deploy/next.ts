import { gateValid } from '../core/gates.js';
import { runPlan, type Run } from '../core/run.js';
import { nextPhase, TERMINAL } from '../core/state.js';
import { t } from '../i18n/index.js';
import { deliveryDir } from './delivery.js';

const PREPARE = '06_deploy_prepare';

/**
 * What the delivery stage needs next, decided from the run state and phase 06 first. A G5 or FINAL record can still be valid
 * after a later deploy-prep stopped, so a valid gate alone never says "done". Empty when the run has no delivery stage yet.
 */
export function deployNeeds(run: Run): string[] {
  if (!runPlan(run).includes(PREPARE)) return [];
  if ((TERMINAL as readonly string[]).includes(run.state.status)) return [];
  const phases = run.state.phases;
  const packaged = phases['05_package']?.status;
  if (packaged !== 'PASS' && packaged !== 'SKIPPED') return [];
  const runId = run.task.run_id;
  switch (run.state.status) {
    case 'DEPLOYED_PENDING_VERIFY':
    case 'WAITING_FOLLOW_UP':
      return [t('deploy.needReportVerify', { runId })];
    case 'VERIFIED':
      return [t('deploy.needReviewFinal', { runId }), t('deploy.needFinalize', { runId }), t('deploy.needVerifiedFail', { runId })];
    case 'UNKNOWN':
      return [t('deploy.needUnknown', { runId })];
    case 'RECOVERY_REQUIRED':
    case 'RECOVERY_FAILED':
      return [t('deploy.needRecoverPlan', { runId })];
    case 'RECOVERY_PLAN_READY':
      return [t('deploy.needReportRecovery', { runId })];
    default:
  }
  const prepared = phases[PREPARE]?.status === 'PASS' && run.state.status === 'READY_FOR_DEPLOYMENT' && gateValid(run, 'G5').valid;
  if (!prepared) return [t('deploy.needPrep', { runId })];
  if (gateValid(run, 'FINAL').valid) return [t('deploy.needDeployByHand', { runId })];
  const target = run.task.deployment_target_id ?? '?';
  return [
    t('deploy.needBackup', { runId, target }),
    t('deploy.needReview', { runId, delivery: deliveryDir(run) }),
    t('deploy.needApproval', { runId, target }),
    t('deploy.needFinal', { runId }),
  ];
}

const RECOVERY_STATES: readonly string[] = ['RECOVERY_REQUIRED', 'RECOVERY_PLAN_READY', 'RECOVERY_FAILED'];
const RECOVERY_DONE: readonly string[] = ['ROLLED_BACK_VERIFIED', 'SUPERSEDED'];

/**
 * The phase a status or resume-check points at. A recovery state always means 09_recover: the failed 07 or 08 phase
 * stays recorded as FAIL, so the plain plan walk would send the person back to it. 09_recover is not in the deploy
 * plan (only the `recover` mode lists it), so it is named here instead of looked up. A finished recovery has no next phase.
 */
export function runNextPhase(run: Run): string {
  if (RECOVERY_STATES.includes(run.state.status)) return '09_recover';
  if (RECOVERY_DONE.includes(run.state.status)) return '';
  return nextPhase(run.state, runPlan(run));
}
