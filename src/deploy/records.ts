import fs from 'node:fs';
import path from 'node:path';
import { deploymentsDir, readJson, writeJsonAtomic } from '../core/store.js';

// Same folder as `targetDir` in reservation.ts; kept local so the two modules do not import each other in a cycle.
const targetDir = (project: string, target: string): string => path.join(deploymentsDir(), project, target);

/** Where a history line's evidence came from: the person alone, or the person with a cited machine evidence file. */
export const EVIDENCE_SOURCES = ['manual', 'manual+machine'] as const;
export type EvidenceSource = (typeof EVIDENCE_SOURCES)[number];

export interface PendingRecord {
  run_id: string;
  target_id: string;
  sha: string;
  package_sha256: string;
  result: 'success' | 'failed' | 'unknown';
  reported_by: string;
  reported_at: string;
  note: string;
  checklist_sha256?: string;
  verify_failed_at?: string;
}

export interface CurrentRecord {
  project_id: string;
  target_id: string;
  sha: string;
  package_sha256: string;
  source: string;
  recorded_by: string;
  verified_at: string;
}

const pendingFile = (project: string, target: string): string => path.join(targetDir(project, target), 'pending.json');
const historyFile = (project: string, target: string): string => path.join(targetDir(project, target), 'history.jsonl');

/** The open deployment, or null. A missing file, invalid JSON or a non-object all read as null (`pending.json` still blocks the target). */
export function readPending(project: string, target: string): PendingRecord | null {
  let rec: unknown;
  try {
    rec = readJson<unknown>(pendingFile(project, target));
  } catch {
    return null;
  }
  return rec !== null && typeof rec === 'object' && !Array.isArray(rec) ? (rec as PendingRecord) : null;
}

export function writePending(project: string, target: string, rec: PendingRecord): void {
  writeJsonAtomic(pendingFile(project, target), rec);
}

/** Deletes `pending.json` only when it belongs to `runId`. */
export function removePending(project: string, target: string, runId: string): boolean {
  const held = readPending(project, target);
  if (held === null || held.run_id !== runId) return false;
  fs.rmSync(pendingFile(project, target), { force: true });
  return true;
}

/** Appends one history line unless a line with the same `event` and `run_id` exists. Returns whether it wrote. */
export function appendHistoryOnce(
  project: string,
  target: string,
  event: string,
  data: Record<string, unknown> & { run_id: string },
): boolean {
  const file = historyFile(project, target);
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (line.trim() === '') continue;
      try {
        const o = JSON.parse(line) as { event?: unknown; run_id?: unknown };
        if (o.event === event && o.run_id === data.run_id) return false;
      } catch {
        // a damaged line never matches
      }
    }
  }
  const at = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify({ event, ...data, at }) + '\n', 'utf8');
  return true;
}

/** The `event` of the last readable history line, or null. Damaged or empty lines are skipped. */
export function lastHistoryEvent(project: string, target: string): string | null {
  const file = historyFile(project, target);
  let lines: string[];
  try {
    lines = fs.readFileSync(file, 'utf8').split('\n');
  } catch {
    return null; // missing or unreadable: no warning, and acquire goes on
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const o = JSON.parse(lines[i]!) as { event?: unknown };
      if (o !== null && typeof o === 'object' && typeof o.event === 'string') return o.event;
    } catch {
      // a damaged or empty line is skipped
    }
  }
  return null;
}

export function writeCurrent(project: string, target: string, rec: CurrentRecord): void {
  writeJsonAtomic(path.join(targetDir(project, target), 'current.json'), rec);
}
