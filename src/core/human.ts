import { randomInt } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { reason, t } from '../i18n/index.js';
import { BACKUP_ITEMS } from './backup-items.js';
import { sha256File, sha256Text } from './hash.js';
import { lockPath } from './locks.js';
import {
  backupBinding, deployBinding, finalizeBinding, recoveryPlanSha, reportDeployBinding, reportRecoveryBinding, reportVerifyBinding, sqlApprovalBinding,
  prodVerifyBinding, unrehearsedBinding,
} from '../deploy/approval-binding.js';
import { runbookState } from '../deploy/runbook.js';
import { loadProfile, profileBinding } from '../project/profile.js';
import { protectText, assertSafeToken, findSecrets } from './redact.js';
import { fail, type Args } from './result.js';
import { loadRun } from './run.js';
import { readJson, shipyardHome, writeJsonAtomic } from './store.js';
import { isInteractive } from './tty.js';

/** Spec 5.1a. `record-approval` actions are separate decisions because their tiers differ. */
export const DECISIONS: Record<string, { tier: 'general' | 'formal' }> = {
  'confirm-scope': { tier: 'general' },
  'confirm-analysis': { tier: 'general' },
  'confirm-test-plan': { tier: 'general' },
  'knowledge-confirm': { tier: 'general' },
  'confirm-visible': { tier: 'general' },
  'record-approval:test-env-update': { tier: 'general' },
  'record-approval:standalone-override': { tier: 'general' },
  'record-review': { tier: 'general' },
  'approve-profile': { tier: 'formal' },
  'runbook-confirm': { tier: 'formal' },
  baseline: { tier: 'formal' },
  'record-approval:deploy': { tier: 'formal' },
  'record-approval:sql-timing': { tier: 'formal' },
  'record-approval:sql-order': { tier: 'formal' },
  'record-approval:unrehearsed': { tier: 'formal' },
  'record-backup': { tier: 'formal' },
  'report-deploy': { tier: 'formal' },
  'report-verify': { tier: 'formal' },
  'report-recovery': { tier: 'formal' },
  'confirm-prod-verify': { tier: 'formal' },
  finalize: { tier: 'formal' },
  'lock-break': { tier: 'formal' },
};

export const FORMAL_DECISIONS = Object.keys(DECISIONS).filter((d) => DECISIONS[d]!.tier === 'formal');

export const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const CODE_RE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/;
const TTL_MS = 24 * 3600 * 1000;

export const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

/** Makes a value safe to print on the person's terminal (no escape sequences or carriage returns). */
export function printable(v: string): string {
  return v.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');
}

/** Options a request may carry; all values are validated strings. */
export const REQUEST_ARGS = [
  'run-id', 'project-id', 'target-id', 'resource', 'sha', 'note', 'valid-hours', 'backup-ref', 'items', 'restorable', 'result', 'path', 'prod-evidence',
] as const;

/** The keys the generic binding covered before M3a; adding a request option must never change an old hash. */
const LEGACY_BINDING_ARGS = ['run-id', 'project-id', 'target-id', 'resource', 'sha'] as const;

/** Which decisions may carry the M3a options (Task 10 and 11 use them). */
const OPTION_DECISIONS: Record<string, string[]> = {
  'valid-hours': ['record-approval:deploy', 'confirm-prod-verify'],
  'backup-ref': ['record-backup'],
  items: ['record-backup'],
  restorable: ['record-backup'],
  result: ['report-deploy', 'report-verify', 'report-recovery'],
  path: ['report-verify', 'report-recovery'],
  'prod-evidence': ['report-verify'],
};
/** Allowed `--result` values per decision. */
const RESULT_VALUES: Record<string, string[]> = {
  'report-deploy': ['success', 'failed', 'unknown'],
  'report-verify': ['pass', 'fail'],
  'report-recovery': ['rolled-back', 'failed', 'unknown', 'superseded'],
};
const MAX_CHECKLIST_BYTES = 1024 * 1024;
const RUN_SCOPED = ['record-approval:sql-timing', 'record-approval:sql-order', 'record-approval:unrehearsed', 'record-approval:deploy', 'record-backup',
  'report-deploy', 'report-verify', 'report-recovery', 'confirm-prod-verify', 'finalize'];
export { BACKUP_ITEMS };
/** A deploy approval is valid for 1 to 72 hours. */
const MAX_VALID_HOURS = 72;

export interface DecisionRequest {
  code: string;
  decision: string;
  args: Record<string, string>;
  binding_fingerprint: string;
  created_at: string;
  expires_at: string;
}

const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

export const requestsDir = (): string => path.join(shipyardHome(), 'requests');

/** Only call with a code that already passed CODE_RE. */
export function requestPath(code: string): string {
  if (!CODE_RE.test(code)) fail('INVALID_ARGUMENT', t('core.codeFormat'));
  return path.join(requestsDir(), `${code}.json`);
}

function str(a: Args, k: string): string | undefined {
  const v = a[k];
  return typeof v === 'string' ? v : undefined;
}

function need(a: Args, k: string): string {
  const v = str(a, k);
  if (!v) fail('INVALID_ARGUMENT', t('core.argRequired', { name: k }));
  return v;
}

/** Validates request arguments and returns the cleaned set. */
export function cleanRequestArgs(a: Args, decision?: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of REQUEST_ARGS) {
    const v = str(a, k);
    if (v === undefined) continue;
    if (k === 'run-id' || k === 'project-id' || k === 'target-id') assertSafeToken(v, `--${k}`);
    else if (k === 'resource' && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(v)) {
      fail('INVALID_ARGUMENT', t('core.resourceChars'));
    } else if (k === 'sha' && !/^[0-9a-fA-F]{7,64}$/.test(v)) fail('INVALID_ARGUMENT', t('core.shaHex'));
    else if (k in OPTION_DECISIONS) {
      if (!decision || !OPTION_DECISIONS[k]!.includes(decision)) fail('INVALID_ARGUMENT', t('core.optionNotAllowed', { name: k }));
      if (k === 'valid-hours' && !(/^\d{1,5}$/.test(v) && Number(v) >= 1 && Number(v) <= MAX_VALID_HOURS)) {
        fail('INVALID_ARGUMENT', t('env.validHours', { max: MAX_VALID_HOURS }));
      }
      if (k === 'backup-ref' && (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(v) || findSecrets(v).length > 0)) {
        fail('INVALID_ARGUMENT', t('core.backupRefChars'));
      }
      if (k === 'items' && !(v.split(',').length <= BACKUP_ITEMS.length && v.split(',').every((x) => (BACKUP_ITEMS as readonly string[]).includes(x)))) {
        fail('INVALID_ARGUMENT', t('core.itemsChars'));
      }
      if (k === 'restorable' && v !== 'yes' && v !== 'no') fail('INVALID_ARGUMENT', t('core.restorableYesNo'));
      if (k === 'result' && !RESULT_VALUES[decision]!.includes(v)) {
        fail('INVALID_ARGUMENT', t('core.resultValue', { allowed: RESULT_VALUES[decision]!.join(', ') }));
      }
      if (k === 'prod-evidence') assertSafeToken(v, '--prod-evidence');
      if (k === 'path') {
        let ok = false;
        try {
          const st = fs.statSync(v);
          ok = path.isAbsolute(v) && st.isFile() && st.size <= MAX_CHECKLIST_BYTES;
        } catch {
          ok = false;
        }
        if (!ok) fail('INVALID_ARGUMENT', t('core.pathInvalid'));
      }
    } else if (k === 'note') {
      if (v.length > 500) fail('INVALID_ARGUMENT', t('core.noteTooLong'));
      if (CONTROL_CHARS.test(v)) fail('INVALID_ARGUMENT', t('core.noteControlChars'));
      out[k] = protectText(v);
      continue;
    }
    out[k] = v;
  }
  if (decision === 'baseline') {
    if (!out['project-id']) fail('INVALID_ARGUMENT', t('core.argRequired', { name: 'project-id' }));
    if (!out['target-id']) fail('INVALID_ARGUMENT', t('core.argRequired', { name: 'target-id' }));
    if (!/^[0-9a-f]{40}$/.test(out.sha ?? '')) {
      fail('INVALID_ARGUMENT', t('core.shaFull'));
    }
    if (!loadProfile(out['project-id'])) fail('PROFILE_NOT_FOUND', t('core.profileNotFound', { path: out['project-id'] }));
  }
  if (decision === 'runbook-confirm') {
    if (!out['project-id']) fail('INVALID_ARGUMENT', t('core.argRequired', { name: 'project-id' }));
    if (!out['target-id']) fail('INVALID_ARGUMENT', t('core.argRequired', { name: 'target-id' }));
  }
  if (decision && RUN_SCOPED.includes(decision)) {
    if (!out['run-id']) fail('INVALID_ARGUMENT', t('core.argRequired', { name: 'run-id' }));
    if ((decision === 'record-approval:unrehearsed' || decision === 'record-approval:deploy' || decision === 'record-backup') && !out['target-id']) {
      fail('INVALID_ARGUMENT', t('core.argRequired', { name: 'target-id' }));
    }
  }
  if (decision === 'report-deploy' || decision === 'report-verify' || decision === 'report-recovery') {
    if (!out.result) fail('INVALID_ARGUMENT', t('core.argRequired', { name: 'result' }));
    if (decision === 'report-verify' && out.result === 'pass' && !out.path) fail('INVALID_ARGUMENT', t('core.argRequired', { name: 'path' }));
    if (decision === 'report-recovery') {
      if (out.result === 'superseded') {
        if (!out.note) fail('INVALID_ARGUMENT', t('core.argRequired', { name: 'note' }));
        if (out.path) fail('INVALID_ARGUMENT', t('core.optionNotAllowed', { name: 'path' }));
      } else if (out.result === 'rolled-back' && !out.path) fail('INVALID_ARGUMENT', t('core.argRequired', { name: 'path' }));
    }
  }
  return out;
}

/** Hash of what the human is approving; changes whenever the approved thing changes. */
export function bindingFingerprint(decision: string, args: Args): string {
  if (decision === 'approve-profile') {
    return sha256Text(profileBinding(need(args, 'project-id')));
  }
  if (decision === 'runbook-confirm') {
    const sha = runbookState(need(args, 'project-id'), need(args, 'target-id')).sha256;
    if (!sha) fail('RUNBOOK_NOT_FOUND', t('deploy.runbookNotFound', { target: need(args, 'target-id') }));
    return sha;
  }
  if (decision === 'record-approval:sql-timing' || decision === 'record-approval:sql-order') {
    return sqlApprovalBinding(decision.split(':')[1]!, loadRun(need(args, 'run-id')));
  }
  if (decision === 'record-approval:unrehearsed') {
    return unrehearsedBinding(loadRun(need(args, 'run-id')), need(args, 'target-id')).binding;
  }
  if (decision === 'record-approval:deploy') {
    return deployBinding(loadRun(need(args, 'run-id')), need(args, 'target-id'), str(args, 'valid-hours')).binding;
  }
  if (decision === 'record-backup') {
    return backupBinding(loadRun(need(args, 'run-id')), need(args, 'target-id'), need(args, 'backup-ref'), need(args, 'items'), str(args, 'restorable'));
  }
  if (decision === 'confirm-prod-verify') return prodVerifyBinding(loadRun(need(args, 'run-id')), str(args, 'valid-hours'));
  if (decision === 'report-deploy') return reportDeployBinding(loadRun(need(args, 'run-id')), need(args, 'result'));
  if (decision === 'report-verify') return reportVerifyBinding(loadRun(need(args, 'run-id')), need(args, 'result'), str(args, 'path'), str(args, 'prod-evidence'));
  if (decision === 'report-recovery') {
    return reportRecoveryBinding(loadRun(need(args, 'run-id')), need(args, 'result'), str(args, 'path'));
  }
  if (decision === 'finalize') return finalizeBinding(loadRun(need(args, 'run-id')));
  if (decision === 'baseline') return sha256Text(`${need(args, 'target-id')}|${need(args, 'sha')}`);
  if (decision === 'lock-break') {
    const sha = sha256File(lockPath(need(args, 'resource')));
    if (!sha) fail('LOCK_NOT_FOUND', t('core.lockNotFound'));
    return sha;
  }
  return sha256Text(
    [decision, ...LEGACY_BINDING_ARGS.map((k) => str(args, k) ?? '')].join('|'),
  );
}

export function createRequest(decision: string, args: Args): { code: string; fingerprint: string } {
  if (!DECISIONS[decision]) fail('INVALID_ARGUMENT', reason('UNKNOWN_DECISION', 'core.unknownDecision', { decision }));
  if (DECISIONS[decision].tier !== 'formal') {
    fail('INVALID_ARGUMENT', reason('NOT_FORMAL_DECISION', 'core.notFormalDecisionDirect', { decision }));
  }
  const clean = cleanRequestArgs(args, decision);
  if (decision === 'approve-profile') {
    const profile = loadProfile(need(args, 'project-id'));
    if (profile && profile.status !== 'DRAFT') fail('PROFILE_NOT_DRAFT', t('core.profileNotDraft', { project: profile.project_id, status: profile.status }));
  }
  const fingerprint = bindingFingerprint(decision, { _: [], ...clean });
  let code = '';
  for (let tries = 0; tries < 20; tries++) {
    let c = '';
    for (let i = 0; i < 8; i++) c += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    if (!fs.existsSync(requestPath(c)) && !fs.existsSync(usedPath(c))) {
      code = c;
      break;
    }
  }
  if (!code) fail('WRITE_FAILED', t('core.requestCodeAlloc'));
  const now = Date.now();
  const req: DecisionRequest = {
    code,
    decision,
    args: clean,
    binding_fingerprint: fingerprint,
    created_at: iso(now),
    expires_at: iso(now + TTL_MS),
  };
  writeJsonAtomic(requestPath(code), req);
  return { code, fingerprint };
}

/** Re-validates stored args with the request-time rules; rejects unknown keys and non-strings. */
export function validateStoredArgs(stored: Record<string, unknown>, decision?: string): Record<string, string> {
  const clean = cleanRequestArgs({ _: [], ...(stored as Record<string, string>) }, decision);
  const a = Object.entries(stored).sort();
  const b = Object.entries(clean).sort();
  if (JSON.stringify(a) !== JSON.stringify(b)) fail('REQUEST_INVALID', t('core.requestArgsMalformed'));
  return clean;
}

/** Loads and shape-checks a request; null if missing. */
export function loadRequest(code: string): DecisionRequest | null {
  const r = readJson<DecisionRequest>(requestPath(code));
  if (r === null) return null;
  const ok =
    r && typeof r === 'object' && r.code === code && typeof r.decision === 'string' &&
    DECISIONS[r.decision]?.tier === 'formal' && r.args && typeof r.args === 'object' &&
    typeof r.binding_fingerprint === 'string' && typeof r.expires_at === 'string';
  if (!ok) fail('REQUEST_INVALID', t('core.requestFileMalformed'));
  return r;
}

/** A claimed request: renamed here before it executes, so it can never run twice. */
export const usedPath = (code: string): string => requestPath(code).replace(/\.json$/, '.used');

/** Atomically claims a request. False if someone else already did (or it is gone). */
export function claimRequest(code: string): boolean {
  try {
    fs.renameSync(requestPath(code), usedPath(code));
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
}

export function deleteRequest(code: string): void {
  fs.rmSync(requestPath(code), { force: true });
}

export type Executor = (
  decision: string,
  args: Args,
  approvedBy: string,
  expectedFingerprint: string,
) => Promise<Record<string, unknown>>;
const executors = new Map<string, Executor>();

export function registerExecutor(decision: string, fn: Executor): void {
  executors.set(decision, fn);
}
export const hasExecutor = (decision: string): boolean => executors.has(decision);

/** Not reachable from argv. Re-checks the TTY itself as defense in depth. */
export async function executeDecision(
  decision: string,
  args: Args,
  approvedBy: string,
  expectedFingerprint: string,
): Promise<Record<string, unknown>> {
  if (!isInteractive()) fail('HUMAN_TTY_REQUIRED', t('core.ttyRequired'));
  if (DECISIONS[decision]?.tier !== 'formal') fail('INVALID_ARGUMENT', reason('NOT_FORMAL_DECISION', 'core.notFormalDecision', { decision }));
  const fn = executors.get(decision);
  if (!fn) fail('NOT_IN_M1', t('core.notInM1', { decision }));
  let now = '';
  try {
    now = bindingFingerprint(decision, args);
  } catch {
    /* treated as stale below */
  }
  if (!now || now !== expectedFingerprint) fail('REQUEST_STALE', t('core.requestStale'));
  return fn(decision, args, approvedBy, expectedFingerprint);
}

// The approve-profile executor lives in project/approve.ts and the baseline executor in project/baseline.ts.
// Until an executor is registered, approving that decision is BLOCKED NOT_IN_M1.
registerExecutor('lock-break', async (_d, args, _by, expected) => {
  const resource = need(args, 'resource');
  const p = lockPath(resource);
  const sha = sha256File(p);
  if (!sha) fail('LOCK_NOT_FOUND', t('core.lockNotFoundRes', { resource }));
  if (sha !== expected) fail('REQUEST_STALE', t('core.lockChanged'));
  fs.rmSync(p, { force: true });
  return { released: resource, lock_sha256: sha };
});

/** Validates the prompted approver name. */
export function cleanApproverName(raw: string): string {
  const name = raw.trim();
  if (!name) fail('INVALID_ARGUMENT', t('core.nameEmpty'));
  const safe = protectText(name);
  if (safe !== name || !/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,79}$/u.test(name)) {
    fail('INVALID_ARGUMENT', t('core.nameChars'));
  }
  return name;
}
