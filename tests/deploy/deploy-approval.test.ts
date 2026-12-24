import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { runMain } from '../../src/cli.js';
import { loadRun } from '../../src/core/run.js';
import * as tty from '../../src/core/tty.js';
import { deliveryDir } from '../../src/deploy/delivery.js';
import { runAtG4 } from '../helpers/delivery.js';
import { json, tmp } from '../helpers/project.js';

vi.mock('../../src/core/tty.js', () => ({
  isInteractive: vi.fn(() => true),
  prompt: vi.fn(async () => ''),
  say: vi.fn(),
}));
const promptMock = vi.mocked(tty.prompt);

let home: string;
let work: string;
const saved = process.env.SHIPYARD_HOME;

beforeEach(() => {
  home = tmp('shipyard-dap-home-');
  work = tmp('shipyard-dap-work-');
  process.env.SHIPYARD_HOME = home;
  vi.mocked(tty.isInteractive).mockReturnValue(true);
});
afterEach(() => {
  delete process.env.TEST_TGZ;
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const sy = async (...a: string[]) => json((await runMain(a)).stdout);
const fingerprintThenName = (req: Record<string, unknown>) => {
  promptMock.mockReset();
  promptMock.mockResolvedValueOnce(req.fingerprint8 as string).mockResolvedValueOnce('Alice');
};
async function approveFlow(args: string[]) {
  const req = await sy('request', ...args);
  expect(req.status, JSON.stringify(req)).toBe('NEED_USER');
  fingerprintThenName(req);
  return sy('approve', req.code as string);
}
const DEPLOY = (id: string, ...x: string[]) => ['record-approval:deploy', '--run-id', id, '--target-id', 'prod', ...x];
const BACKUP = (id: string, ...x: string[]) => ['record-backup', '--run-id', id, '--target-id', 'prod', ...x];
const approvalFile = (dir: string, name: string) => path.join(dir, 'approvals', name);
const readJ = (p: string) => JSON.parse(fs.readFileSync(p, 'utf8'));
const editStored = (code: unknown, change: Record<string, string>) => {
  const rf = path.join(home, 'requests', `${code}.json`);
  const stored = readJ(rf);
  fs.writeFileSync(rf, JSON.stringify({ ...stored, args: { ...stored.args, ...change } }));
};

async function prepared() {
  const s = await runAtG4({ home, work });
  const prep = json((await runMain(['deploy-prep', '--run-id', s.id])).stdout);
  expect(prep.status, JSON.stringify(prep)).toBe('PASS');
  return s;
}
const review = async (id: string, result = 'pass') =>
  expect(json((await runMain(['record-review', '--run-id', id, '--gate', 'release', '--result', result, '--approved-by', 'Reviewer'])).stdout).status).toBe('PASS');

test('record-backup and record-approval --action deploy called directly are HUMAN_TTY_REQUIRED', async () => {
  const { id } = await runAtG4({ home, work });
  const b = await runMain(['record-backup', '--run-id', id]);
  expect(b.code).toBe(3);
  expect(json(b.stdout).reasons).toEqual(['HUMAN_TTY_REQUIRED']);
  const d = await runMain(['record-approval', '--run-id', id, '--action', 'deploy', '--approved-by', 'x']);
  expect(d.code).toBe(3);
  expect(json(d.stdout).reasons).toEqual(['HUMAN_TTY_REQUIRED']);
});

test('request record-approval:deploy before deploy-prep is APPROVAL_BEFORE_DELIVERY', async () => {
  const { id } = await runAtG4({ home, work });
  expect(await sy('request', ...DEPLOY(id))).toMatchObject({ status: 'ERROR', code: 'APPROVAL_BEFORE_DELIVERY' });
});

test('G5 PASS without a release review is blocked REVIEW_MISSING', async () => {
  const { id, dir } = await prepared();
  expect(await approveFlow(DEPLOY(id))).toMatchObject({ status: 'BLOCKED', reasons: ['REVIEW_MISSING'] });
  expect(fs.existsSync(approvalFile(dir, 'deploy-prod.json'))).toBe(false);
});

test('a failed review is REVIEW_FAILED', async () => {
  const { id } = await prepared();
  await review(id, 'fail');
  expect(await approveFlow(DEPLOY(id))).toMatchObject({ status: 'BLOCKED', reasons: ['REVIEW_FAILED'] });
});

test('review PASS writes the file with the default 24 hours', async () => {
  const { id, dir } = await prepared();
  await review(id);
  const r = await approveFlow(DEPLOY(id));
  expect(r, JSON.stringify(r)).toMatchObject({ status: 'DONE', approved_by: 'Alice' });
  const rec = readJ(approvalFile(dir, 'deploy-prod.json'));
  const g5 = readJ(path.join(dir, 'evidence', 'gates', 'G5.json'));
  expect(rec).toMatchObject({
    run_id: id, action: 'deploy', target_id: 'prod', approved_by: 'Alice',
    package_fingerprint: g5.detail.package_fingerprint, delivery_fingerprint: g5.detail.delivery_fingerprint,
  });
  expect(Date.parse(rec.expires_at) - Date.parse(rec.approved_at)).toBe(24 * 3600 * 1000);
});

test('--valid-hours 5 is honoured and 73 is INVALID_ARGUMENT', async () => {
  const { id, dir } = await prepared();
  await review(id);
  expect(await sy('request', ...DEPLOY(id, '--valid-hours', '73'))).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
  expect(await sy('request', ...DEPLOY(id, '--valid-hours', '0'))).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
  await approveFlow(DEPLOY(id, '--valid-hours', '5'));
  const rec = readJ(approvalFile(dir, 'deploy-prod.json'));
  expect(Date.parse(rec.expires_at) - Date.parse(rec.approved_at)).toBe(5 * 3600 * 1000);
});

test('editing --valid-hours in the stored request is REQUEST_STALE', async () => {
  const { id, dir } = await prepared();
  await review(id);
  const req = await sy('request', ...DEPLOY(id, '--valid-hours', '5'));
  editStored(req.code, { 'valid-hours': '70' });
  fingerprintThenName(req);
  expect(await sy('approve', req.code as string)).toMatchObject({ status: 'BLOCKED', reasons: ['REQUEST_STALE'] });
  expect(fs.existsSync(approvalFile(dir, 'deploy-prod.json'))).toBe(false);
});

test('a delivery file changing between request and approve is REQUEST_STALE', async () => {
  const { id, dir } = await prepared();
  await review(id);
  const req = await sy('request', ...DEPLOY(id));
  const dd = deliveryDir(loadRun(id));
  const f = fs.readdirSync(dd).find((n) => fs.statSync(path.join(dd, n)).isFile())!;
  fs.appendFileSync(path.join(dd, f), '\nchanged');
  fingerprintThenName(req);
  expect(await sy('approve', req.code as string)).toMatchObject({ status: 'BLOCKED', reasons: ['REQUEST_STALE'] });
  expect(fs.existsSync(approvalFile(dir, 'deploy-prod.json'))).toBe(false);
});

test('a run that is no longer READY_FOR_DEPLOYMENT is APPROVAL_BEFORE_DELIVERY even with a valid G5', async () => {
  const { id, dir } = await prepared();
  await review(id);
  const req = await sy('request', ...DEPLOY(id));
  const sf = path.join(dir, 'state.json');
  fs.writeFileSync(sf, JSON.stringify({ ...readJ(sf), status: 'BLOCKED' }));
  fingerprintThenName(req);
  expect(await sy('approve', req.code as string)).toMatchObject({ status: 'BLOCKED', reasons: ['APPROVAL_BEFORE_DELIVERY'] });
  expect(fs.existsSync(approvalFile(dir, 'deploy-prod.json'))).toBe(false);
});

test('a target that is not the run target is APPROVAL_TARGET_MISMATCH', async () => {
  const { id, dir } = await prepared();
  await review(id);
  const r = await approveFlow(['record-approval:deploy', '--run-id', id, '--target-id', 'other']);
  expect(r).toMatchObject({ status: 'BLOCKED', reasons: ['APPROVAL_TARGET_MISMATCH'] });
  expect(fs.existsSync(approvalFile(dir, 'deploy-other.json'))).toBe(false);
});

test('record-backup writes the file; secrets, bad items and missing options are refused', async () => {
  const { id, dir } = await runAtG4({ home, work });
  const r = await approveFlow(BACKUP(id, '--items', 'database,program,config', '--restorable', 'yes', '--backup-ref', 'nightly-0612'));
  expect(r, JSON.stringify(r)).toMatchObject({ status: 'DONE', approved_by: 'Alice' });
  expect(readJ(approvalFile(dir, 'backup-prod.json'))).toMatchObject({
    run_id: id, target_id: 'prod', backup_ref: 'nightly-0612', items: ['config', 'database', 'program'], restorable: 'yes', verified_by: 'Alice',
  });
  const bad = async (...x: string[]) => (await sy('request', ...x)).code;
  expect(await bad(...BACKUP(id, '--items', 'program', '--backup-ref', 'Password=abc123'))).toBe('INVALID_ARGUMENT');
  expect(await bad(...BACKUP(id, '--items', 'program,disk', '--backup-ref', 'x1'))).toBe('INVALID_ARGUMENT');
  expect(await bad('record-backup', '--run-id', id, '--items', 'program', '--backup-ref', 'x1')).toBe('INVALID_ARGUMENT');
  expect(await bad(...BACKUP(id, '--items', 'program'))).toBe('INVALID_ARGUMENT');
});

test('editing a backup value in the stored request is REQUEST_STALE', async () => {
  const { id, dir } = await runAtG4({ home, work });
  const req = await sy('request', ...BACKUP(id, '--items', 'program', '--restorable', 'yes', '--backup-ref', 'nightly-0612'));
  editStored(req.code, { restorable: 'no' });
  fingerprintThenName(req);
  expect(await sy('approve', req.code as string)).toMatchObject({ status: 'BLOCKED', reasons: ['REQUEST_STALE'] });
  expect(fs.existsSync(approvalFile(dir, 'backup-prod.json'))).toBe(false);
});
