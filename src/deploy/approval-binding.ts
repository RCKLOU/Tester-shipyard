import path from 'node:path';
import { sha256File, sha256Text } from '../core/hash.js';
import { fail } from '../core/result.js';
import type { Run } from '../core/run.js';
import { readJson } from '../core/store.js';
import { t } from '../i18n/index.js';
import type { ProdPlan } from '../prodverify/plan.js';
import { deliveryDir, deliveryFingerprint } from './delivery.js';
import { readPending } from './records.js';
import { runbookState } from './runbook.js';

/** JSON with object keys sorted at every level, so equal data always gives equal text. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** SHA-256 of the canonical `migration_order` in the run's change analysis. */
export function migrationOrderSha(run: Run): string {
  const analysis = readJson<{ migration_order?: unknown }>(path.join(run.dir, 'scope', 'change-analysis.json'));
  if (analysis === null || analysis.migration_order === undefined) fail('ANALYSIS_NOT_FOUND', t('deploy.analysisNotFound'));
  return sha256Text(canonicalJson(analysis.migration_order));
}

/** Binding of the sql-timing and sql-order approvals: the action, the run and the migration order. */
export function sqlApprovalBinding(action: string, run: Run): string {
  return sha256Text(`${action}|${run.task.run_id}|${migrationOrderSha(run)}`);
}

/** Binding of the unrehearsed approval: the run, the target and the current runbook file hash. */
export function unrehearsedBinding(run: Run, targetId: string): { binding: string; runbookSha: string; confirmed: boolean } {
  const state = runbookState(run.task.project_id, targetId);
  if (!state.exists) fail('RUNBOOK_NOT_FOUND', t('deploy.runbookNotFound', { target: targetId }));
  return {
    binding: sha256Text(`unrehearsed|${run.task.run_id}|${targetId}|${state.sha256}`),
    runbookSha: state.sha256,
    confirmed: state.confirmed,
  };
}


/** The effective validity of a deploy approval, in hours (default 24). */
export const deployValidHours = (raw: string | undefined): number => (raw === undefined || raw === '' ? 24 : Number(raw));

/** Binding of the deploy approval: the run, the target, the delivery folder as it is on disk now and the validity. */
export function deployBinding(run: Run, targetId: string, validHours: string | undefined): { binding: string; deliveryFingerprint: string } {
  const fp = deliveryFingerprint(deliveryDir(run));
  if (!fp) fail('APPROVAL_BEFORE_DELIVERY', t('deploy.approvalBeforeDelivery'));
  return {
    binding: sha256Text(`deploy|${run.task.run_id}|${targetId}|${fp.fingerprint}|${deployValidHours(validHours)}`),
    deliveryFingerprint: fp.fingerprint,
  };
}

/** Items of a backup record, sorted and without repeats, so the same set always gives the same text. */
export const backupItemList = (raw: string): string[] => [...new Set(raw.split(',').filter((x) => x !== ''))].sort();

/** Binding of the backup record: the run, the target and the three values the person is vouching for. */
export function backupBinding(run: Run, targetId: string, backupRef: string, items: string, restorable: string | undefined): string {
  return sha256Text(['record-backup', run.task.run_id, targetId, backupRef, backupItemList(items).join(','), restorable ?? 'unknown'].join('|'));
}

/** SHA-256 of the recovery plan file on disk; '' when there is none yet. */
export const recoveryPlanSha = (run: Run): string => sha256File(path.join(run.dir, 'recovery', 'recovery-plan.md'));

/** Binding of report-deploy: the run, its state, the reported result and the delivery folder as it is now. */
export function reportDeployBinding(run: Run, result: string): string {
  const fp = deliveryFingerprint(deliveryDir(run));
  // A deploy that happened must always be reportable toward recovery, so only `success` needs the delivery folder.
  if (!fp && result === 'success') fail('APPROVAL_BEFORE_DELIVERY', t('deploy.approvalBeforeDelivery'));
  return sha256Text(`report-deploy|${run.task.run_id}|${run.state.status}|${result}|${fp?.fingerprint ?? ''}`);
}

/** The prod-verify evidence file of a session. */
export const prodEvidencePath = (run: Run, session: string): string => path.join(run.dir, 'evidence', 'prod-verify', `${session}.json`);

/**
 * Binding of report-verify: the run, its state, the result and the checklist file bytes ('' when no file).
 * With a prod evidence session the evidence file hash is appended; without it the text is exactly as before.
 */
export function reportVerifyBinding(run: Run, result: string, file: string | undefined, prodEvidence?: string): string {
  const base = `report-verify|${run.task.run_id}|${run.state.status}|${result}|${file ? sha256File(file) : ''}`;
  return sha256Text(prodEvidence ? `${base}|prod-evidence|${prodEvidence}|${sha256File(prodEvidencePath(run, prodEvidence))}` : base);
}

/** Binding of report-recovery: as report-verify, plus the recovery plan the person followed. */
export function reportRecoveryBinding(run: Run, result: string, file: string | undefined): string {
  return sha256Text(`report-recovery|${run.task.run_id}|${run.state.status}|${result}|${file ? sha256File(file) : ''}|${recoveryPlanSha(run)}`);
}

/** Binding of finalize: the run, its state and the checklist hash kept in pending.json ('' when pending is gone). */
export function finalizeBinding(run: Run): string {
  const target = run.task.deployment_target_id;
  const pending = target ? readPending(run.task.project_id, target) : null;
  return sha256Text(`finalize|${run.task.run_id}|${run.state.status}|${pending?.checklist_sha256 ?? ''}`);
}

/** Binding of confirm-prod-verify: the run, the plan's URLs and login regex, the cases and steps files as they are on disk now, and the validity. */
export function prodVerifyBinding(run: Run, validHours: string | undefined): string {
  const dir = path.join(run.dir, 'prod-verify');
  const plan = readJson<ProdPlan>(path.join(dir, 'plan.json'));
  if (plan === null) fail('PROD_PLAN_MISSING', t('deploy.pvPlanMissing'));
  return sha256Text(
    [
      'confirm-prod-verify', run.task.run_id, plan.url, [...plan.login_origins].sort().join(','), String(plan.login_regex ?? ''),
      sha256File(path.join(dir, 'cases.json')), sha256File(path.join(dir, 'steps.md')), String(validHours ?? 24),
    ].join('|'),
  );
}
