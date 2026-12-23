import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { BACKUP_ITEMS } from '../core/backup-items.js';
import { sha256File } from '../core/hash.js';
import { SAFE_TOKEN } from '../core/redact.js';
import { projectDir, readJson } from '../core/store.js';
import { TARGET_OS, type ProjectProfile } from '../project/profile.js';

export { TARGET_OS };
export type TargetOs = (typeof TARGET_OS)[number];

export const ALLOWED_RUN_VARS = ['sha', 'package_path', 'migrations'] as const;
export const ALLOWED_REHEARSAL_VARS = ['site_url', 'package_path'] as const;
export const ALLOWED_MIGRATION_VARS = ['file'] as const;

export const RunbookStep = z.object({
  id: z.string(),
  action: z.string(),
  run: z.string().optional(),
  expected: z.string(),
  stop_if: z.string(),
});
export type RunbookStep = z.infer<typeof RunbookStep>;

export const Runbook = z.object({
  schema_version: z.literal('1.0'),
  project_id: z.string(),
  target_id: z.string().regex(SAFE_TOKEN),
  os: z.enum(TARGET_OS),
  status: z.enum(['DRAFT', 'CONFIRMED']),
  backup_items: z.array(z.enum(BACKUP_ITEMS)),
  /** One migration file per call; the only variable is `{{file}}`. */
  migration_command: z.string().nullable(),
  sections: z.object({
    backup: z.array(RunbookStep),
    deploy: z.array(RunbookStep),
    verify: z.array(RunbookStep),
    rollback: z.array(RunbookStep),
  }),
  rehearsal: z.array(z.string()),
});
export type Runbook = z.infer<typeof Runbook>;

export const runbookDir = (projectId: string): string => path.join(projectDir(projectId), 'runbooks');

export interface RunbookState {
  exists: boolean;
  confirmed: boolean;
  rehearsed: boolean;
  sha256: string;
  runbook: Runbook | null;
  path: string;
}

/** A runbook is confirmed only while its confirm file holds the current file hash; rehearsed only when confirmed and the rehearsal holds the same hash. */
export function runbookState(projectId: string, targetId: string): RunbookState {
  const dir = runbookDir(projectId);
  const file = path.join(dir, `${targetId}.json`);
  const sha256 = sha256File(file);
  if (sha256 === '') return { exists: false, confirmed: false, rehearsed: false, sha256: '', runbook: null, path: file };
  const confirmedSha = readJson<{ runbook_sha256?: unknown }>(path.join(dir, `${targetId}.confirm.json`))?.runbook_sha256;
  const rehearsalSha = readJson<{ runbook_sha256?: unknown }>(path.join(dir, `${targetId}.rehearsal.json`))?.runbook_sha256;
  let runbook: Runbook | null = null;
  try {
    const r = Runbook.safeParse(JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')));
    runbook = r.success ? r.data : null;
  } catch {
    runbook = null;
  }
  const confirmed = runbook !== null && confirmedSha === sha256;
  return { exists: true, confirmed, rehearsed: confirmed && rehearsalSha === sha256, sha256, runbook, path: file };
}

/** JSON paths (`a`, `b[0].c`) whose value is `UNKNOWN` or holds `<UNKNOWN` anywhere (a placeholder inside a command line counts). */
export function findUnknown(value: unknown, prefix = ''): string[] {
  if (typeof value === 'string') return value === 'UNKNOWN' || value.includes('<UNKNOWN') ? [prefix] : [];
  if (Array.isArray(value)) return value.flatMap((v, i) => findUnknown(v, `${prefix}[${i}]`));
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).flatMap(([k, v]) => findUnknown(v, prefix === '' ? k : `${prefix}.${k}`));
  }
  return [];
}

const names = (texts: (string | undefined | null)[]): string[] => {
  const out = new Set<string>();
  for (const s of texts) for (const m of (s ?? '').matchAll(/\{\{([^{}]*)\}\}/g)) out.add(m[1]!);
  return [...out].sort();
};

/** Every `{{name}}` in the run lines, the rehearsal lines and the migration command; sorted and unique per place. */
export function runbookVariables(rb: Runbook): { run: string[]; rehearsal: string[]; migration: string[] } {
  const steps = [...rb.sections.backup, ...rb.sections.deploy, ...rb.sections.verify, ...rb.sections.rollback];
  return {
    run: names(steps.map((s) => s.run)),
    rehearsal: names(rb.rehearsal),
    migration: names([rb.migration_command]),
  };
}

export function findTarget(profile: ProjectProfile, targetId: string): { target_id: string; os: TargetOs; label?: string } | null {
  return profile.targets?.find((x) => x.target_id === targetId) ?? null;
}
