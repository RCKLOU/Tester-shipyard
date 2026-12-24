import fs from 'node:fs';
import path from 'node:path';
import type { Run } from '../core/run.js';
import { deploymentsDir, readJson, writeJsonAtomic } from '../core/store.js';
import { reason, t } from '../i18n/index.js';
import { appendHistoryOnce } from './records.js';

export interface Reservation {
  run_id: string;
  delivery_fingerprint: string;
  at: string;
}

export const targetDir = (project: string, target: string): string => path.join(deploymentsDir(), project, target);

/** The run holding the target, or null. A file that is not an object counts as a reservation by an unknown run. */
export function readReservation(project: string, target: string): Reservation | null {
  const file = path.join(targetDir(project, target), 'reservation.json');
  if (!fs.existsSync(file)) return null;
  const rec = readJson<Partial<Reservation>>(file);
  const o = rec !== null && typeof rec === 'object' && !Array.isArray(rec) ? rec : {};
  return {
    run_id: typeof o.run_id === 'string' ? o.run_id : '',
    delivery_fingerprint: typeof o.delivery_fingerprint === 'string' ? o.delivery_fingerprint : '',
    at: typeof o.at === 'string' ? o.at : '',
  };
}

/** Reserves the target for `runId` (the same run reserving again rewrites the one file). Release goes through `releaseTarget`. */
export function reserveTarget(project: string, target: string, runId: string, fingerprint: string): void {
  const rec: Reservation = { run_id: runId, delivery_fingerprint: fingerprint, at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z') };
  writeJsonAtomic(path.join(targetDir(project, target), 'reservation.json'), rec);
}

/** Removes `reservation.json` only when `runId` holds it, and logs `reservation-released`. False when nothing was released. */
export function releaseTarget(project: string, target: string, runId: string, why: string): boolean {
  const held = readReservation(project, target);
  if (held === null || held.run_id !== runId) return false;
  // History first: if the removal fails, a retry finds the reservation still held and the line is not written twice.
  appendHistoryOnce(project, target, 'reservation-released', { run_id: runId, why });
  fs.rmSync(path.join(targetDir(project, target), 'reservation.json'), { force: true });
  return true;
}

/** DEPLOYMENT_UNVERIFIED reason when an earlier deployment of the target is still open, else null. */
export function pendingReason(project: string, target: string): string | null {
  return fs.existsSync(path.join(targetDir(project, target), 'pending.json')) ? reason('DEPLOYMENT_UNVERIFIED', 'analyze.deploymentUnverified') : null;
}

/** TARGET_RESERVED reason when another run holds the target, else null. */
export function reservedReason(project: string, target: string, runId: string): string | null {
  const held = readReservation(project, target);
  if (held === null || held.run_id === runId) return null;
  return reason('TARGET_RESERVED', 'deploy.prepReserved', { target, runId: held.run_id || '?' });
}

/** BASELINE_CHANGED reason when the deployed version is not the run's baseline (a missing current.json counts as changed), else null. */
export function baselineReason(project: string, target: string, run: Run): string | null {
  const deployed = readJson<{ sha?: unknown }>(path.join(targetDir(project, target), 'current.json'))?.sha;
  if (typeof deployed === 'string' && deployed !== '' && deployed === run.task.baseline_sha) return null;
  const none = t('deploy.prepNone');
  return reason('BASELINE_CHANGED', 'deploy.prepBaselineChanged', {
    target,
    current: typeof deployed === 'string' && deployed !== '' ? deployed : none,
    baseline: run.task.baseline_sha ?? none,
  });
}
