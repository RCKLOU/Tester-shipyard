import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { runMain } from '../../src/cli.js';
import { sha256Text } from '../../src/core/hash.js';
import { bindingFingerprint, executeDecision } from '../../src/core/human.js';
import { loadRun } from '../../src/core/run.js';
import * as tty from '../../src/core/tty.js';
import { approvalValid } from '../../src/deploy/approvals.js';
import {
  canonicalJson, finalizeBinding, migrationOrderSha, recoveryPlanSha, reportDeployBinding, reportRecoveryBinding, reportVerifyBinding, sqlApprovalBinding,
} from '../../src/deploy/approval-binding.js';
import { deliveryDir, deliveryFingerprint } from '../../src/deploy/delivery.js';
import { runbookDir, runbookState } from '../../src/deploy/runbook.js';
import { discover, json, makeNodeRepo, tmp, validDraft, writeDraft } from '../helpers/project.js';

vi.mock('../../src/core/tty.js', () => ({
  isInteractive: vi.fn(() => true),
  prompt: vi.fn(async () => ''),
  say: vi.fn(),
}));
const isInteractive = vi.mocked(tty.isInteractive);
const promptMock = vi.mocked(tty.prompt);

let home: string;
let work: string;
let repo: string;
let runId: string;
let runDir: string;
const saved = process.env.SHIPYARD_HOME;

const ORDER_A = { by_name: [], collisions: [], files: ['a.sql', 'b.sql'] };
const ORDER_A_REORDERED_KEYS = { files: ['a.sql', 'b.sql'], collisions: [], by_name: [] };
const analysisPath = () => path.join(runDir, 'scope', 'change-analysis.json');
const writeAnalysis = (order: unknown) => {
  fs.mkdirSync(path.dirname(analysisPath()), { recursive: true });
  fs.writeFileSync(analysisPath(), JSON.stringify({ run_id: runId, migration_order: order }));
};

beforeEach(async () => {
  home = tmp('shipyard-appr-home-');
  work = tmp('shipyard-appr-work-');
  process.env.SHIPYARD_HOME = home;
  isInteractive.mockReturnValue(true);
  repo = makeNodeRepo(path.join(work, 'repo')).dir;
  await discover('demo', repo);
  await runMain(['init', '--project-id', 'demo', '--draft', writeDraft(work, validDraft(repo))]);
  const pf = path.join(home, 'projects', 'demo', 'project-profile.json');
  const prof = JSON.parse(fs.readFileSync(pf, 'utf8'));
  fs.writeFileSync(
    pf,
    JSON.stringify({ ...prof, status: 'APPROVED', approved_by: 'Alice', repo_config_sha256: 'absent', targets: [{ target_id: 'prod', os: 'linux' }] }, null, 2),
  );
  const r = json((await runMain(['new', '--project-id', 'demo', '--mode', 'test'])).stdout);
  runId = r.run_id as string;
  runDir = path.join(home, 'runs', 'demo', runId);
  writeAnalysis(ORDER_A);
});
afterEach(() => {
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});

const sy = async (...a: string[]) => json((await runMain(a)).stdout);
/** request, then approve at a mocked TTY with the right fingerprint prefix. */
async function approveFlow(decision: string, ...extra: string[]) {
  const req = await sy('request', decision, ...extra);
  expect(req.status).toBe('NEED_USER');
  promptMock.mockReset();
  promptMock.mockResolvedValueOnce(req.fingerprint8 as string).mockResolvedValueOnce('Alice');
  return sy('approve', req.code as string);
}
const approvalFile = (name: string) => path.join(runDir, 'approvals', name);
const readApproval = (name: string) => JSON.parse(fs.readFileSync(approvalFile(name), 'utf8'));

test.each(['sql-order', 'unrehearsed', 'sql-timing', 'deploy'])('record-approval --action %s called directly is HUMAN_TTY_REQUIRED', async (action) => {
  const r = await runMain(['record-approval', '--run-id', runId, '--action', action, '--approved-by', 'owner']);
  expect(r.code).toBe(3);
  expect(json(r.stdout).reasons).toEqual(['HUMAN_TTY_REQUIRED']);
});

test('the generic binding of an existing decision is unchanged (hash computed at HEAD before the change)', () => {
  expect(bindingFingerprint('confirm-scope', { _: [], 'run-id': 'r1', 'target-id': 'prod' })).toBe(
    '163bd1467b9d2fdf6b8a8db7259f2b5aa5b0225af1718bf40057aa71819736c5',
  );
});

test('canonicalJson sorts keys recursively', () => {
  expect(canonicalJson(ORDER_A)).toBe(canonicalJson(ORDER_A_REORDERED_KEYS));
  expect(canonicalJson({ b: [{ y: 1, x: 2 }], a: null })).toBe('{"a":null,"b":[{"x":2,"y":1}]}');
});

test.each(['sql-order', 'sql-timing'])('request then approve record-approval:%s writes the file and approvalValid accepts it', async (action) => {
  const r = await approveFlow(`record-approval:${action}`, '--run-id', runId);
  expect(r).toMatchObject({ status: 'DONE', approved_by: 'Alice' });
  const rec = readApproval(`${action}-any.json`);
  expect(rec).toMatchObject({ run_id: runId, action, migration_order_sha256: sha256Text(canonicalJson(ORDER_A)), approved_by: 'Alice' });
  expect(typeof rec.approved_at).toBe('string');
  const run = loadRun(runId);
  const check = (x: Record<string, unknown>) => (x.migration_order_sha256 === migrationOrderSha(run) ? [] : ['SQL_ORDER_STALE']);
  expect(approvalValid(run, `${action}-any.json`, check)).toEqual([]);
  expect(sqlApprovalBinding(action, run)).toBe(sha256Text(`${action}|${runId}|${rec.migration_order_sha256}`));
});

test('approvalValid reports MISSING for an absent file', () => {
  const run = loadRun(runId);
  expect(approvalValid(run, 'sql-order-any.json', () => [])).toEqual(['SQL_ORDER_MISSING']);
  expect(approvalValid(run, 'unrehearsed-prod-1.json', () => [])).toEqual(['UNREHEARSED_MISSING']);
});

test('the order changing between request and approve is REQUEST_STALE', async () => {
  const req = await sy('request', 'record-approval:sql-order', '--run-id', runId);
  writeAnalysis({ ...ORDER_A, files: ['c.sql'] });
  promptMock.mockReset();
  promptMock.mockResolvedValueOnce(req.fingerprint8 as string).mockResolvedValueOnce('Alice');
  const r = await sy('approve', req.code as string);
  expect(r).toMatchObject({ status: 'BLOCKED', reasons: ['REQUEST_STALE'] });
  expect(fs.existsSync(approvalFile('sql-order-any.json'))).toBe(false);
});

test('a new analysis order after approval makes approvalValid stale', async () => {
  await approveFlow('record-approval:sql-order', '--run-id', runId);
  writeAnalysis({ ...ORDER_A, files: ['c.sql'] });
  const run = loadRun(runId);
  const check = (x: Record<string, unknown>) => (x.migration_order_sha256 === migrationOrderSha(run) ? [] : ['SQL_ORDER_STALE']);
  expect(approvalValid(run, 'sql-order-any.json', check)).toEqual(['SQL_ORDER_STALE']);
});

test('sql-order without a run-id or analysis is refused', async () => {
  expect((await sy('request', 'record-approval:sql-order')).status).toBe('ERROR');
  fs.rmSync(analysisPath());
  expect(await sy('request', 'record-approval:sql-order', '--run-id', runId)).toMatchObject({ status: 'ERROR', code: 'ANALYSIS_NOT_FOUND' });
});

const rbFile = () => path.join(runbookDir('demo'), 'prod.json');
const step = (id: string) => ({ id, action: `do ${id}`, run: 'echo ok', expected: 'ok', stop_if: 'error' });
const runbook = (extra: Record<string, unknown> = {}) => ({
  schema_version: '1.0', project_id: 'demo', target_id: 'prod', os: 'linux', status: 'DRAFT',
  backup_items: ['program'], migration_command: null,
  sections: { backup: [step('b1')], deploy: [step('d1')], verify: [step('v1')], rollback: [step('r1')] },
  rehearsal: [], ...extra,
});
const putRunbook = (rb: unknown) => {
  fs.mkdirSync(runbookDir('demo'), { recursive: true });
  fs.writeFileSync(rbFile(), JSON.stringify(rb, null, 2));
};
const RB_ARGS = { _: [] as string[], 'project-id': 'demo', 'target-id': 'prod' };
const confirmRunbook = () => executeDecision('runbook-confirm', RB_ARGS, 'Alice', bindingFingerprint('runbook-confirm', RB_ARGS));
const unArgs = () => ({ _: [] as string[], 'run-id': runId, 'target-id': 'prod' });

test('unrehearsed on an unconfirmed runbook is blocked RUNBOOK_NOT_CONFIRMED', async () => {
  putRunbook(runbook());
  const args = unArgs();
  const r = await executeDecision('record-approval:unrehearsed', args, 'Alice', bindingFingerprint('record-approval:unrehearsed', args));
  expect(r).toEqual({ blocked: 'RUNBOOK_NOT_CONFIRMED' });
  expect(fs.existsSync(approvalFile('unrehearsed-prod.json'))).toBe(false);
});

test('unrehearsed without a runbook file cannot be requested', async () => {
  expect(await sy('request', 'record-approval:unrehearsed', '--run-id', runId, '--target-id', 'prod')).toMatchObject({ status: 'ERROR', code: 'RUNBOOK_NOT_FOUND' });
});

test('unrehearsed on a confirmed runbook writes the file; editing the runbook makes it stale', async () => {
  putRunbook(runbook());
  expect(await confirmRunbook()).toMatchObject({ target_id: 'prod' });
  const r = await approveFlow('record-approval:unrehearsed', '--run-id', runId, '--target-id', 'prod');
  expect(r).toMatchObject({ status: 'DONE' });
  const rec = readApproval('unrehearsed-prod.json');
  const state = runbookState('demo', 'prod');
  expect(rec).toMatchObject({ run_id: runId, target_id: 'prod', runbook_sha256: state.sha256, approved_by: 'Alice' });
  const run = loadRun(runId);
  const check = (x: Record<string, unknown>) => (x.runbook_sha256 === runbookState('demo', 'prod').sha256 ? [] : ['UNREHEARSED_STALE']);
  expect(approvalValid(run, 'unrehearsed-prod.json', check)).toEqual([]);
  putRunbook(runbook({ backup_items: ['program', 'config'] }));
  expect(approvalValid(run, 'unrehearsed-prod.json', check)).toEqual(['UNREHEARSED_STALE']);
});

test('the new request arguments are validated', async () => {
  const bad = async (...a: string[]) => (await sy('request', ...a)).code;
  expect(await bad('record-approval:deploy', '--run-id', runId, '--target-id', 'prod', '--valid-hours', '0')).toBe('INVALID_ARGUMENT');
  expect(await bad('record-approval:deploy', '--run-id', runId, '--target-id', 'prod', '--valid-hours', 'x')).toBe('INVALID_ARGUMENT');
  expect(await bad('record-backup', '--run-id', runId, '--target-id', 'prod', '--restorable', 'maybe')).toBe('INVALID_ARGUMENT');
  expect(await bad('record-backup', '--run-id', runId, '--target-id', 'prod', '--backup-ref', 'a b')).toBe('INVALID_ARGUMENT');
  expect(await bad('record-approval:sql-order', '--run-id', runId, '--valid-hours', '5')).toBe('INVALID_ARGUMENT');
});

// ---- M3b Task 2: after-deploy decisions ----
const setStatus = (status: string) => {
  const p = path.join(runDir, 'state.json');
  const s = JSON.parse(fs.readFileSync(p, 'utf8'));
  fs.writeFileSync(p, JSON.stringify({ ...s, status }));
};
const makeDelivery = (content = 'x') => {
  const d = deliveryDir(loadRun(runId));
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'a.txt'), content);
};
const checklist = (content = '{"items":[]}') => {
  const f = path.join(work, 'checklist.json');
  fs.writeFileSync(f, content);
  return f;
};
const reqCode = async (...a: string[]) => {
  const r = await runMain(['request', ...a]);
  const o = json(r.stdout);
  return { code: r.code, reasons: (o.reasons ?? [o.code]) as string[] | undefined };
};

test('after-deploy options: invalid or misplaced values are INVALID_ARGUMENT', async () => {
  const f = checklist();
  const bad = async (...a: string[]) => (await reqCode(...a)).reasons?.[0];
  expect(await bad('record-backup', '--run-id', runId, '--target-id', 'prod', '--backup-ref', 'x1', '--items', 'program', '--result', 'pass')).toBe('INVALID_ARGUMENT');
  expect(await bad('report-deploy', '--run-id', runId, '--result', 'maybe')).toBe('INVALID_ARGUMENT');
  expect(await bad('report-deploy', '--run-id', runId)).toBe('INVALID_ARGUMENT');
  expect(await bad('report-verify', '--run-id', runId, '--result', 'success', '--path', f)).toBe('INVALID_ARGUMENT');
  expect(await bad('report-recovery', '--run-id', runId, '--result', 'superseded')).toBe('INVALID_ARGUMENT');
  expect(await bad('report-verify', '--run-id', runId, '--result', 'pass')).toBe('INVALID_ARGUMENT');
  expect(await bad('report-verify', '--run-id', runId, '--result', 'pass', '--path', 'relative.json')).toBe('INVALID_ARGUMENT');
  expect(await bad('report-verify', '--run-id', runId, '--result', 'pass', '--path', path.join(work, 'missing.json'))).toBe('INVALID_ARGUMENT');
  const big = path.join(work, 'big.json');
  fs.writeFileSync(big, Buffer.alloc(1024 * 1024 + 1, 0x20));
  expect(await bad('report-verify', '--run-id', runId, '--result', 'pass', '--path', big)).toBe('INVALID_ARGUMENT');
  expect(await bad('finalize', '--run-id', runId, '--result', 'pass')).toBe('INVALID_ARGUMENT');
  for (const d of ['report-deploy', 'report-verify', 'report-recovery', 'finalize']) {
    expect(await bad(d, '--result', 'pass')).toBe('INVALID_ARGUMENT');
  }
  expect(await bad('finalize')).toBe('INVALID_ARGUMENT');
});

test('report-verify may omit path for fail; report-recovery superseded needs a note', async () => {
  makeDelivery();
  setStatus('DEPLOYED_PENDING_VERIFY');
  expect((await reqCode('report-verify', '--run-id', runId, '--result', 'fail')).code).toBe(2);
  setStatus('RECOVERY_PLAN_READY');
  expect((await reqCode('report-recovery', '--run-id', runId, '--result', 'superseded', '--note', 'fixed forward')).code).toBe(2);
  expect((await reqCode('report-recovery', '--run-id', runId, '--result', 'unknown')).code).toBe(2);
  expect((await reqCode('report-recovery', '--run-id', runId, '--result', 'rolled-back')).reasons?.[0]).toBe('INVALID_ARGUMENT');
});

test('after-deploy bindings change with state, result, file and plan', () => {
  makeDelivery();
  const run = () => loadRun(runId);
  const f = checklist();
  setStatus('READY_FOR_DEPLOYMENT');
  const d1 = reportDeployBinding(run(), 'success');
  expect(reportDeployBinding(run(), 'failed')).not.toBe(d1);
  makeDelivery('changed');
  expect(reportDeployBinding(run(), 'success')).not.toBe(d1);
  setStatus('UNKNOWN');
  const v1 = reportVerifyBinding(run(), 'pass', f);
  setStatus('DEPLOYED_PENDING_VERIFY');
  const v2 = reportVerifyBinding(run(), 'pass', f);
  expect(v2).not.toBe(v1);
  checklist('{"items":[ ]}');
  expect(reportVerifyBinding(run(), 'pass', f)).not.toBe(v2);
  expect(reportVerifyBinding(run(), 'fail', undefined)).toBe(reportVerifyBinding(run(), 'fail', undefined));
  expect(recoveryPlanSha(run())).toBe('');
  const r1 = reportRecoveryBinding(run(), 'superseded', undefined);
  fs.mkdirSync(path.join(runDir, 'recovery'));
  fs.writeFileSync(path.join(runDir, 'recovery', 'recovery-plan.md'), 'plan');
  expect(recoveryPlanSha(run())).toBe(sha256Text('plan'));
  expect(reportRecoveryBinding(run(), 'superseded', undefined)).not.toBe(r1);
  const fin1 = finalizeBinding(run());
  setStatus('VERIFIED');
  expect(finalizeBinding(run())).not.toBe(fin1);
  expect(fin1).toBe(sha256Text(`finalize|${runId}|DEPLOYED_PENDING_VERIFY|`));
  expect(r1).toBe(sha256Text(`report-recovery|${runId}|DEPLOYED_PENDING_VERIFY|superseded||`));
});

test('bindings of earlier decisions are unchanged', () => {
  expect(bindingFingerprint('baseline', { _: [], 'target-id': 't1', sha: SHA40 })).toBe(sha256Text(`t1|${SHA40}`));
  makeDelivery();
  const run = loadRun(runId);
  expect(bindingFingerprint('record-approval:deploy', { _: [], 'run-id': runId, 'target-id': 'prod' })).toBe(
    sha256Text(`deploy|${runId}|prod|${deliveryFingerprint(deliveryDir(run))!.fingerprint}|24`),
  );
  expect(bindingFingerprint('record-backup', { _: [], 'run-id': runId, 'target-id': 'prod', 'backup-ref': 'b1', items: 'program' })).toBe(
    sha256Text(['record-backup', runId, 'prod', 'b1', 'program', 'unknown'].join('|')),
  );
  expect(bindingFingerprint('confirm-scope', { _: [], 'run-id': runId })).toBe(sha256Text(`confirm-scope|${runId}||||`));
});
const SHA40 = 'a'.repeat(40);
