import fs from 'node:fs';
import path from 'node:path';
import { gateValid, type GateRecord } from '../core/gates.js';
import { registerExecutor } from '../core/human.js';
import { protectText } from '../core/redact.js';
import { loadRun, type Run } from '../core/run.js';
import { appendEvent, readJson, writeJsonAtomic } from '../core/store.js';
import { backupItemList, deployValidHours, migrationOrderSha, unrehearsedBinding } from './approval-binding.js';
import { deliveryDir, deliveryFingerprint } from './delivery.js';
import { reviewValid } from './review.js';

const now = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
const approvalsDir = (run: Run): string => path.join(run.dir, 'approvals');

/** `sql-order-any.json` gives SQL_ORDER, `unrehearsed-prod-1.json` gives UNREHEARSED. */
export function approvalName(file: string): string {
  const m = /^(sql-timing|sql-order|[^-]+)-/.exec(file) ?? [];
  return (m[1] ?? file.replace(/\.json$/, '')).toUpperCase().replace(/-/g, '_');
}

/**
 * Shared by the gates and checks that need a formal approval file in `<run>/approvals/`.
 * `<APPROVAL>_MISSING` when the file is absent, `<APPROVAL>_INVALID` when it is not a JSON object,
 * otherwise whatever reasons `check` returns for its content.
 */
export function approvalValid(run: Run, file: string, check: (rec: Record<string, unknown>) => string[]): string[] {
  const p = path.join(approvalsDir(run), file);
  if (!fs.existsSync(p)) return [`${approvalName(file)}_MISSING`];
  const rec = readJson<unknown>(p);
  if (rec === null || typeof rec !== 'object' || Array.isArray(rec)) return [`${approvalName(file)}_INVALID`];
  return check(rec as Record<string, unknown>);
}

// These run only after approve has checked the TTY, the typed fingerprint and the binding.
for (const action of ['sql-timing', 'sql-order'] as const) {
  registerExecutor(`record-approval:${action}`, async (_decision, args, approvedBy) => {
    const run = loadRun(String(args['run-id'] ?? ''));
    const record = {
      run_id: run.task.run_id,
      action,
      migration_order_sha256: migrationOrderSha(run),
      approved_by: approvedBy,
      approved_at: now(),
      note: String(args.note ?? ''),
    };
    writeJsonAtomic(path.join(approvalsDir(run), `${action}-any.json`), record);
    appendEvent(run.dir, 'approval', { action, target: 'any', by: approvedBy });
    return { action, run_id: run.task.run_id, migration_order_sha256: record.migration_order_sha256 };
  });
}

registerExecutor('record-approval:unrehearsed', async (_decision, args, approvedBy) => {
  const run = loadRun(String(args['run-id'] ?? ''));
  const targetId = String(args['target-id'] ?? '');
  const { runbookSha, confirmed } = unrehearsedBinding(run, targetId);
  if (!confirmed) return { blocked: 'RUNBOOK_NOT_CONFIRMED' };
  const record = {
    run_id: run.task.run_id,
    target_id: targetId,
    runbook_sha256: runbookSha,
    approved_by: approvedBy,
    approved_at: now(),
    note: String(args.note ?? ''),
  };
  writeJsonAtomic(path.join(approvalsDir(run), `unrehearsed-${targetId}.json`), record);
  appendEvent(run.dir, 'approval', { action: 'unrehearsed', target: targetId, by: approvedBy });
  return { action: 'unrehearsed', run_id: run.task.run_id, target_id: targetId, runbook_sha256: runbookSha };
});

registerExecutor('record-approval:deploy', async (_decision, args, approvedBy) => {
  const run = loadRun(String(args['run-id'] ?? ''));
  const targetId = String(args['target-id'] ?? '');
  if (targetId !== run.task.deployment_target_id) return { blocked: 'APPROVAL_TARGET_MISMATCH' };
  // An earlier G5 can stay valid after a later deploy-prep stopped, so the run state counts too.
  if (run.state.status !== 'READY_FOR_DEPLOYMENT') return { blocked: 'APPROVAL_BEFORE_DELIVERY' };
  const fp = deliveryDir(run);
  const current = deliveryFingerprint(fp);
  if (current === null) return { blocked: 'APPROVAL_BEFORE_DELIVERY' };
  const g5 = readJson<GateRecord>(path.join(run.dir, 'evidence', 'gates', 'G5.json'));
  const detail = (g5?.detail ?? {}) as { delivery_fingerprint?: string; package_fingerprint?: string };
  if (!gateValid(run, 'G5').valid) {
    return { blocked: g5?.status === 'PASS' && detail.delivery_fingerprint !== current.fingerprint ? 'DELIVERY_CHANGED' : 'APPROVAL_BEFORE_DELIVERY' };
  }
  const review = reviewValid(run, 'release', current.fingerprint);
  if (review !== '') return { blocked: review };
  const hours = deployValidHours(typeof args['valid-hours'] === 'string' ? args['valid-hours'] : undefined);
  const at = Date.now();
  const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const record = {
    run_id: run.task.run_id,
    action: 'deploy',
    target_id: targetId,
    package_fingerprint: detail.package_fingerprint ?? '',
    delivery_fingerprint: current.fingerprint,
    approved_by: approvedBy,
    approved_at: iso(at),
    expires_at: iso(at + hours * 3600 * 1000),
    note: String(args.note ?? ''),
  };
  writeJsonAtomic(path.join(approvalsDir(run), `deploy-${targetId}.json`), record);
  appendEvent(run.dir, 'approval', { action: 'deploy', target: targetId, by: approvedBy });
  return { action: 'deploy', run_id: run.task.run_id, target_id: targetId, expires_at: record.expires_at, delivery_fingerprint: current.fingerprint };
});

registerExecutor('record-backup', async (_decision, args, approvedBy) => {
  const run = loadRun(String(args['run-id'] ?? ''));
  const targetId = String(args['target-id'] ?? '');
  if (targetId !== run.task.deployment_target_id) return { blocked: 'APPROVAL_TARGET_MISMATCH' };
  const restorable = args.restorable === 'yes' || args.restorable === 'no' ? args.restorable : 'unknown';
  const record = {
    run_id: run.task.run_id,
    target_id: targetId,
    backup_ref: protectText(String(args['backup-ref'] ?? '')),
    items: backupItemList(String(args.items ?? '')),
    restorable,
    verified_by: approvedBy,
    recorded_at: now(),
  };
  writeJsonAtomic(path.join(approvalsDir(run), `backup-${targetId}.json`), record);
  appendEvent(run.dir, 'backup-recorded', { target: targetId, by: approvedBy, restorable });
  return { run_id: run.task.run_id, target_id: targetId, items: record.items, restorable };
});
