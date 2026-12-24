import fs from 'node:fs';
import path from 'node:path';
import { expect, vi } from 'vitest';
import { runMain } from '../../src/cli.js';
import { loadRun } from '../../src/core/run.js';
import { writeJsonAtomic } from '../../src/core/store.js';
import { deliveryDir, deliveryFingerprint } from '../../src/deploy/delivery.js';
import { runAtG4 } from './delivery.js';
import { json } from './project.js';

export const sy = async (...a: string[]) => json((await runMain(a)).stdout);

/** deploy-prep PASS, release review, deploy approval and backup records, then FINAL PASS (READY_FOR_DEPLOYMENT). */
export async function atFinal(o: { home: string; work: string }) {
  const s = await runAtG4(o);
  expect((await sy('deploy-prep', '--run-id', s.id)).status).toBe('PASS');
  const fp = deliveryFingerprint(deliveryDir(loadRun(s.id)))!.fingerprint;
  const g5 = JSON.parse(fs.readFileSync(path.join(s.dir, 'evidence', 'gates', 'G5.json'), 'utf8'));
  expect((await sy('record-review', '--run-id', s.id, '--gate', 'release', '--result', 'pass', '--approved-by', 'Reviewer')).status).toBe('PASS');
  const at = Date.now();
  writeJsonAtomic(path.join(s.dir, 'approvals', 'deploy-prod.json'), {
    run_id: s.id, action: 'deploy', target_id: 'prod', package_fingerprint: g5.detail.package_fingerprint, delivery_fingerprint: fp,
    approved_by: 'Alice', approved_at: new Date(at).toISOString(), expires_at: new Date(at + 24 * 3600 * 1000).toISOString(), note: '',
  });
  writeJsonAtomic(path.join(s.dir, 'approvals', 'backup-prod.json'), {
    run_id: s.id, target_id: 'prod', backup_ref: 'nightly', items: ['program'], restorable: 'yes', verified_by: 'Alice', recorded_at: new Date().toISOString(),
  });
  expect((await sy('final-gate', '--run-id', s.id)).status).toBe('PASS');
  return s;
}

export const templatePath = (runId: string): string =>
  path.join(deliveryDir(loadRun(runId)), 'scripts', 'verify-checklist.template.json');

/** The template with every item PASS plus evidence, then `over` applied per item id; `drop` removes items. */
export function filledChecklist(
  runId: string,
  over: Record<string, Record<string, unknown>> = {},
  drop: string[] = [],
): { run_id: string; target_id: string; verified_by: string; items: Record<string, unknown>[] } {
  const tpl = JSON.parse(fs.readFileSync(templatePath(runId), 'utf8'));
  return {
    ...tpl,
    verified_by: 'Alice',
    items: tpl.items
      .filter((i: { id: string }) => !drop.includes(i.id))
      .map((i: { id: string }) => ({ ...i, verdict: 'PASS', evidence: 'looked fine', ...over[i.id] })),
  };
}

/** Runs one formal decision through request then approve. The calling test file must vi.mock src/core/tty.js. */
export async function formal(args: string[], approver = 'Alice') {
  const tty = await import('../../src/core/tty.js');
  const req = await sy('request', ...args);
  expect(req.status, JSON.stringify(req)).toBe('NEED_USER');
  const prompt = vi.mocked(tty.prompt);
  prompt.mockReset();
  prompt.mockResolvedValueOnce(req.fingerprint8 as string).mockResolvedValueOnce(approver);
  return sy('approve', req.code as string);
}

let fileN = 0;
/** atFinal, then report-deploy success and report-verify pass: the run is VERIFIED. */
export async function atVerified(o: { home: string; work: string }) {
  const s = await atFinal(o);
  expect((await formal(['report-deploy', '--run-id', s.id, '--result', 'success'])).status).toBe('DONE');
  const f = path.join(o.work, `verified-${fileN++}.json`);
  fs.writeFileSync(f, JSON.stringify(filledChecklist(s.id)));
  const r = await formal(['report-verify', '--run-id', s.id, '--result', 'pass', '--path', f]);
  expect(r.status, JSON.stringify(r)).toBe('DONE');
  expect(loadRun(s.id).state.status).toBe('VERIFIED');
  return s;
}
