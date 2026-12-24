import path from 'node:path';
import type { Run } from '../core/run.js';
import { readJson } from '../core/store.js';

export type ReviewGate = 'release' | 'final';

export interface ReviewRecord {
  run_id: string;
  gate: ReviewGate;
  verdict: 'PASS' | 'FAIL';
  reviewer: string;
  /** The delivery fingerprint (release) or the verify checklist hash (final) the reviewer judged. */
  bound_to: string;
  findings: string[];
  reviewed_at: string;
}

export const reviewPath = (run: Run, gate: ReviewGate): string => path.join(run.dir, 'evidence', 'reviews', `${gate}.json`);

/**
 * '' when the recorded review passed and is bound to `bind` (the delivery fingerprint computed from disk now;
 * pass '' when the delivery folder is missing). Otherwise REVIEW_MISSING, REVIEW_FAILED or REVIEW_STALE.
 */
export function reviewValid(run: Run, gate: ReviewGate, bind: string): string {
  const rec = readJson<ReviewRecord>(reviewPath(run, gate));
  if (!rec) return 'REVIEW_MISSING';
  if (rec.verdict !== 'PASS') return 'REVIEW_FAILED';
  if (bind === '' || rec.bound_to !== bind) return 'REVIEW_STALE';
  return '';
}
