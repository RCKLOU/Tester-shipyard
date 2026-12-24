import path from 'node:path';
import { reason } from '../i18n/index.js';
import { prodVerifyBinding } from '../deploy/approval-binding.js';
import type { Run } from '../core/run.js';
import { readJson } from '../core/store.js';
import { prodDir, readPlan, type ProdPlan } from './plan.js';

export interface ProdApproval {
  run_id: string;
  binding: string;
  valid_hours: number;
  approved_by: string;
  approved_at: string;
  expires_at: string;
}

/** Run states in which production checks may run. */
export const PROD_VERIFIABLE = ['DEPLOYED_PENDING_VERIFY', 'WAITING_FOLLOW_UP', 'UNKNOWN'];

export const readProdApproval = (run: Run): ProdApproval | null => readJson<ProdApproval>(path.join(prodDir(run), 'approval.json'));

/**
 * Recomputes the binding from the files on disk and checks the run state again; the stored binding is never trusted alone.
 * `reason` is a coded message that starts with the reason code.
 */
export function checkProdApproval(
  run: Run,
  opts: { url?: string; requireUnexpired: boolean },
): { ok: true; plan: ProdPlan; approval: ProdApproval } | { ok: false; reason: string } {
  const approval = readProdApproval(run);
  const plan = readPlan(run);
  if (!approval || !plan || approval.run_id !== run.task.run_id) return { ok: false, reason: reason('PROD_NOT_CONFIRMED', 'deploy.pvNotConfirmed') };
  if (!PROD_VERIFIABLE.includes(run.state.status)) {
    return { ok: false, reason: reason('STATE_NOT_PROD_VERIFIABLE', 'env.pvStateNotVerifiable', { status: run.state.status }) };
  }
  let now = '';
  try {
    now = prodVerifyBinding(run, String(approval.valid_hours));
  } catch {
    /* a missing plan or file counts as stale */
  }
  if (now === '' || now !== approval.binding) return { ok: false, reason: reason('PROD_CONFIRM_STALE', 'deploy.pvConfirmStale') };
  if (opts.requireUnexpired && !(Date.parse(approval.expires_at) > Date.now())) {
    return { ok: false, reason: reason('PROD_CONFIRM_EXPIRED', 'deploy.pvConfirmExpired') };
  }
  if (opts.url !== undefined && opts.url !== plan.url) return { ok: false, reason: reason('PROD_URL_MISMATCH', 'deploy.pvUrlMismatch') };
  return { ok: true, plan, approval };
}
