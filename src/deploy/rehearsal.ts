import fs from 'node:fs';
import path from 'node:path';
import { runShell } from '../core/exec.js';
import { protectText } from '../core/redact.js';
import type { Run } from '../core/run.js';
import { writeJsonAtomic } from '../core/store.js';
import { reason, t } from '../i18n/index.js';
import { readManifest } from '../package/verify.js';
import { runbookDir, runbookState } from './runbook.js';

const LINE_TIMEOUT_MS = 10 * 60 * 1000;
const now = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

export interface RehearsalResult {
  status: 'SKIPPED' | 'PASS' | 'FAILED';
  reason?: string;
}

/**
 * Runs the confirmed runbook's rehearsal lines against the staged site (only `{{site_url}}` and `{{package_path}}`).
 * Skipped without a deployment target, without a confirmed runbook, or without rehearsal lines.
 * On PASS it writes `<target>.rehearsal.json`, bound to the runbook hash and the package fingerprint.
 */
export async function runRehearsal(run: Run, siteUrl: string, stagedDir: string): Promise<RehearsalResult> {
  const targetId = run.task.deployment_target_id;
  if (!targetId) return { status: 'SKIPPED' };
  const state = runbookState(run.task.project_id, targetId);
  if (!state.confirmed || state.runbook === null) return { status: 'SKIPPED' };
  const lines = state.runbook.rehearsal;
  if (lines.length === 0) return { status: 'SKIPPED', reason: reason('RUNBOOK_REHEARSAL_EMPTY', 'deploy.rehearsalEmpty', { target: targetId }) };

  const manifest = readManifest(run);
  const record = path.join(runbookDir(run.task.project_id), `${targetId}.rehearsal.json`);
  // Any failure means no record, so an older PASS for the same runbook hash cannot survive.
  fs.rmSync(record, { force: true });
  const vars = { site_url: siteUrl, package_path: stagedDir };
  for (const [i, line] of lines.entries()) {
    const log = path.join(run.dir, 'artifacts', `rehearsal-${i + 1}.log`);
    const r = await runShell(line, { cwd: stagedDir, vars, logFile: log, timeoutMs: LINE_TIMEOUT_MS });
    if (r.code !== 0 || r.timedOut) {
      const what = r.timedOut ? t('deploy.rehearsalTimedOut', { minutes: LINE_TIMEOUT_MS / 60000 }) : t('deploy.rehearsalExited', { exit: String(r.code) });
      return {
        status: 'FAILED',
        reason: reason('RUNBOOK_REHEARSAL_FAILED', 'deploy.rehearsalFailed', { n: i + 1, what, tail: protectText(r.tail.join(' | ')) }),
      };
    }
  }
  if (!manifest) return { status: 'SKIPPED' };
  writeJsonAtomic(record, {
    runbook_sha256: state.sha256,
    run_id: run.task.run_id,
    package_fingerprint: manifest.fingerprint,
    at: now(),
  });
  return { status: 'PASS' };
}
