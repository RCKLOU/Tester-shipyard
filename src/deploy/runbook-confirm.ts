import fs from 'node:fs';
import path from 'node:path';
import { sha256File } from '../core/hash.js';
import { registerExecutor } from '../core/human.js';
import { findSecrets } from '../core/redact.js';
import { writeJsonAtomic } from '../core/store.js';
import { loadProfile } from '../project/profile.js';
import {
  ALLOWED_MIGRATION_VARS,
  ALLOWED_REHEARSAL_VARS,
  ALLOWED_RUN_VARS,
  findTarget,
  findUnknown,
  runbookState,
  runbookVariables,
} from './runbook.js';

const now = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
const outside = (used: string[], allowed: readonly string[]): boolean => used.some((v) => !allowed.includes(v));

// Runs only after approve has checked the TTY, the typed fingerprint and the binding (the runbook file hash).
registerExecutor('runbook-confirm', async (_decision, args, approvedBy) => {
  const projectId = String(args['project-id'] ?? '');
  const targetId = String(args['target-id'] ?? '');
  const state = runbookState(projectId, targetId);
  if (!state.exists) return { blocked: 'RUNBOOK_NOT_FOUND' };
  const rb = state.runbook;
  if (rb === null || rb.project_id !== projectId || rb.target_id !== targetId) return { blocked: 'RUNBOOK_INVALID' };
  if (findSecrets(fs.readFileSync(state.path, 'utf8')).length > 0) return { blocked: 'RUNBOOK_SECRET_FOUND' };
  if (findUnknown(rb).length > 0) return { blocked: 'RUNBOOK_UNKNOWN_FIELDS' };
  const vars = runbookVariables(rb);
  if (outside(vars.run, ALLOWED_RUN_VARS) || outside(vars.rehearsal, ALLOWED_REHEARSAL_VARS) || outside(vars.migration, ALLOWED_MIGRATION_VARS)) {
    return { blocked: 'RUNBOOK_VARIABLE_UNKNOWN' };
  }
  if (rb.migration_command !== null && !rb.migration_command.includes('{{file}}')) return { blocked: 'RUNBOOK_MIGRATION_NO_FILE' };
  const profile = loadProfile(projectId);
  const target = profile ? findTarget(profile, targetId) : null;
  if (target === null || target.os !== rb.os) return { blocked: 'RUNBOOK_OS_MISMATCH' };

  writeJsonAtomic(state.path, { ...rb, status: 'CONFIRMED' });
  const runbookSha = sha256File(state.path);
  writeJsonAtomic(path.join(path.dirname(state.path), `${targetId}.confirm.json`), {
    runbook_sha256: runbookSha,
    confirmed_by: approvedBy,
    confirmed_at: now(),
  });
  return { project_id: projectId, target_id: targetId, runbook_sha256: runbookSha };
});
