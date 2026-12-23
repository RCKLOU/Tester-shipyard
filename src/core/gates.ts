import fs from 'node:fs';
import path from 'node:path';
import { reason, t } from '../i18n/index.js';
import { deliveryDir, deliveryFingerprint } from '../deploy/delivery.js';
import { currentFingerprint } from '../package/verify.js';
import { filesHash, sha256File, sha256Text } from './hash.js';
import { protectDeep, protectText } from './redact.js';
import { ENGINE_VERSION, fail, type Status } from './result.js';
import { appendEvent, readJson, writeJsonAtomic } from './store.js';
import type { Run, TaskProfile } from './run.js';

export type GateName = 'G0' | 'G1' | 'G2' | 'G3' | 'G4' | 'G5' | 'FINAL';

/** `STALE` is set only by `markGateStale`; a STALE record is never valid. */
export type GateStatus = Status | 'STALE';

export interface GateRecord {
  gate: GateName;
  run_id: string;
  status: GateStatus;
  reasons: string[];
  fingerprint: string;
  at: string;
  detail?: object;
}

const now = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

/** Fingerprint of everything a gate or approval depends on; null parts count as ''. */
export function runFingerprint(t: TaskProfile): string {
  const parts = [
    t.target_sha,
    t.baseline_sha,
    t.scope_hash,
    t.environment_name,
    t.project_profile_sha256,
    ENGINE_VERSION,
    t.repo_config_sha256,
  ].map((p) => (p === null || p === undefined ? '' : String(p)));
  return sha256Text(parts.join('|'));
}

const gatePath = (run: Run, name: GateName): string => path.join(run.dir, 'evidence', 'gates', `${name}.json`);

export function saveGate(
  run: Run,
  name: GateName,
  status: Status,
  reasons: string[] = [],
  detail?: object,
): GateRecord {
  const rec: GateRecord = {
    gate: name,
    run_id: run.task.run_id,
    status,
    reasons: reasons.map(protectText),
    fingerprint: runFingerprint(run.task),
    at: now(),
  };
  if (detail !== undefined) rec.detail = protectDeep(detail);
  writeJsonAtomic(gatePath(run, name), rec);
  appendEvent(run.dir, 'gate', { gate: name, status, reasons: reasons.join('; ') });
  return rec;
}

export function gateValid(run: Run, name: GateName): { valid: boolean; reason: string } {
  const g = readJson<GateRecord>(gatePath(run, name));
  if (!g) return { valid: false, reason: t('core.gateMissing', { name }) };
  if (g.status !== 'PASS') return { valid: false, reason: t('core.gateStatus', { name, status: g.status }) };
  if (g.fingerprint !== runFingerprint(run.task)) {
    return { valid: false, reason: t('core.gateStale', { name }) };
  }
  // The fingerprint holds the profile hash recorded at `new`; rehash the file so an edit after that is caught.
  if (sha256File(run.task.project_profile_ref) !== run.task.project_profile_sha256) {
    return { valid: false, reason: t('core.gateStaleProfile', { name }) };
  }
  // G4 vouches for the package folder it judged; the run fingerprint does not cover those files.
  if (name === 'G4' && (g.detail as { fingerprint?: string } | undefined)?.fingerprint !== currentFingerprint(run)) {
    return { valid: false, reason: t('core.gateStalePackage', { detail: reason('PACKAGE_HASH_MISMATCH', 'core.gatePackageChanged') }) };
  }
  // G5 and FINAL vouch for the delivery folder; it is rehashed from disk on every check, a missing folder is not valid.
  if (name === 'G5' || name === 'FINAL') {
    const d = (g.detail ?? {}) as { delivery?: string; delivery_fingerprint?: string };
    const current = deliveryFingerprint(d.delivery ?? deliveryDir(run));
    if (current === null || current.fingerprint !== d.delivery_fingerprint) {
      return { valid: false, reason: t('core.gateStaleDelivery', { name, detail: reason('DELIVERY_CHANGED', 'core.gateDeliveryChanged') }) };
    }
  }
  if (name === 'FINAL') {
    const g5 = gateValid(run, 'G5');
    if (!g5.valid) return { valid: false, reason: t('core.gateStaleDelivery', { name, detail: reason('G5_NOT_VALID', 'core.gateG5NotValid', { reason: g5.reason }) }) };
  }
  return { valid: true, reason: '' };
}

/** Marks an existing gate record STALE (a later step replaced what it judged); no-op when the gate was never recorded. */
export function markGateStale(run: Run, name: GateName, why: string): boolean {
  const g = readJson<GateRecord>(gatePath(run, name));
  if (!g) return false;
  writeJsonAtomic(gatePath(run, name), { ...g, status: 'STALE', reasons: [...g.reasons, protectText(why)], stale_at: now() });
  appendEvent(run.dir, 'gate', { gate: name, status: 'STALE', reasons: why });
  return true;
}

const approvalPath = (run: Run, name: string): string => path.join(run.dir, 'approvals', `${name}.json`);

export function recordConfirmation(
  run: Run,
  name: 'scope' | 'analysis' | 'test-plan',
  files: string[],
  approvedBy: string,
  extra: object = {},
): void {
  if (files.length === 0) fail('INVALID_ARGUMENT', t('core.filesEmpty'));
  writeJsonAtomic(approvalPath(run, name), {
    ...protectDeep(extra),
    name,
    run_id: run.task.run_id,
    approved_by: protectText(approvedBy),
    fingerprint: runFingerprint(run.task),
    files,
    files_hash: filesHash(run.dir, files),
    at: now(),
  });
  appendEvent(run.dir, 'approval', { name, approved_by: approvedBy });
}

/** The saved confirmation if it still matches the run fingerprint and file contents, else null. */
export function confirmationValid(run: Run, name: string, files: string[]): object | null {
  if (files.length === 0) fail('INVALID_ARGUMENT', t('core.filesEmpty'));
  const rec = readJson<{ fingerprint?: string; files_hash?: string }>(approvalPath(run, name));
  if (!rec) return null;
  if (rec.fingerprint !== runFingerprint(run.task)) return null;
  if (rec.files_hash !== filesHash(run.dir, files)) return null;
  return rec;
}

export { scopeHash, treeFingerprint } from './hash.js';
