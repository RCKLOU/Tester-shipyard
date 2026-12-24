import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { runMain } from '../../src/cli.js';
import { loadRun } from '../../src/core/run.js';
import { deploymentsDir, writeJsonAtomic } from '../../src/core/store.js';
import * as tty from '../../src/core/tty.js';
import { deliveryDir, deliveryFingerprint } from '../../src/deploy/delivery.js';
import { readPending } from '../../src/deploy/records.js';
import { readReservation } from '../../src/deploy/reservation.js';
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
  home = tmp('shipyard-rd-home-');
  work = tmp('shipyard-rd-work-');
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
const readJ = (p: string) => JSON.parse(fs.readFileSync(p, 'utf8'));
const answer = (req: Record<string, unknown>) => {
  promptMock.mockReset();
  promptMock.mockResolvedValueOnce(req.fingerprint8 as string).mockResolvedValueOnce('Alice');
};
const REPORT = (id: string, result: string) => ['report-deploy', '--run-id', id, '--result', result, '--note', 'done by hand'];
async function report(id: string, result: string) {
  const req = await sy('request', ...REPORT(id, result));
  expect(req.status, JSON.stringify(req)).toBe('NEED_USER');
  answer(req);
  return sy('approve', req.code as string);
}
const history = (): Record<string, unknown>[] => {
  const f = path.join(deploymentsDir(), 'demo', 'prod', 'history.jsonl');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};
const reported = () => history().filter((h) => h.event === 'deploy-reported');

/** deploy-prep PASS, release review, deploy approval and backup records, then FINAL PASS. */
async function atFinal() {
  const s = await runAtG4({ home, work });
  const prep = await sy('deploy-prep', '--run-id', s.id);
  expect(prep.status, JSON.stringify(prep)).toBe('PASS');
  const fp = deliveryFingerprint(deliveryDir(loadRun(s.id)))!.fingerprint;
  const g5 = readJ(path.join(s.dir, 'evidence', 'gates', 'G5.json'));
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
const status = (id: string) => loadRun(id).state.status;

test('success: DEPLOYED_PENDING_VERIFY, pending written, one history line, phase 07 PASS, reservation kept', async () => {
  const s = await atFinal();
  const r = await report(s.id, 'success');
  expect(r.status, JSON.stringify(r)).toBe('DONE');
  expect(r.result).toMatchObject({ state: 'DEPLOYED_PENDING_VERIFY', result: 'success' });
  expect(status(s.id)).toBe('DEPLOYED_PENDING_VERIFY');
  expect(readPending('demo', 'prod')).toMatchObject({ run_id: s.id, target_id: 'prod', result: 'success', reported_by: 'Alice', note: 'done by hand' });
  expect(reported()).toHaveLength(1);
  expect(readJ(path.join(s.dir, 'state.json')).phases['07_human_deploy'].status).toBe('PASS');
  expect(readReservation('demo', 'prod')?.run_id).toBe(s.id);
});

test('failed: RECOVERY_REQUIRED, phase 07 FAIL', async () => {
  const s = await atFinal();
  expect((await report(s.id, 'failed')).status).toBe('DONE');
  expect(status(s.id)).toBe('RECOVERY_REQUIRED');
  expect(readJ(path.join(s.dir, 'state.json')).phases['07_human_deploy'].status).toBe('FAIL');
  expect(readPending('demo', 'prod')?.result).toBe('failed');
});

test('unknown then unknown is STILL_UNKNOWN; unknown then success is DEPLOYED_PENDING_VERIFY', async () => {
  const s = await atFinal();
  expect((await report(s.id, 'unknown')).status).toBe('DONE');
  expect(status(s.id)).toBe('UNKNOWN');
  expect(readJ(path.join(s.dir, 'state.json')).phases['07_human_deploy'].status).toBe('BLOCKED');
  const again = await report(s.id, 'unknown');
  expect(again).toMatchObject({ status: 'BLOCKED', reasons: ['STILL_UNKNOWN'] });
  expect(status(s.id)).toBe('UNKNOWN');
  expect((await report(s.id, 'success')).status).toBe('DONE');
  expect(status(s.id)).toBe('DEPLOYED_PENDING_VERIFY');
  expect(readPending('demo', 'prod')?.result).toBe('success');
  expect(reported()).toMatchObject([{ result: 'unknown' }]);
  expect(history().filter((h) => h.event === 'deploy-resolved')).toMatchObject([{ result: 'success' }]);
});

test('Review Focus 4: a delivery script edited before the request is FINAL_GATE_STALE, state unchanged', async () => {
  const s = await atFinal();
  const dd = deliveryDir(loadRun(s.id));
  const sh = fs.readdirSync(dd, { recursive: true }).map(String).find((n) => /\.(sh|ps1)$/.test(n))!;
  fs.appendFileSync(path.join(dd, sh), '\n# edited');
  const r = await report(s.id, 'success');
  expect(r).toMatchObject({ status: 'BLOCKED', reasons: ['FINAL_GATE_STALE'] });
  expect(status(s.id)).toBe('READY_FOR_DEPLOYMENT');
  expect(readPending('demo', 'prod')).toBeNull();
  expect(reported()).toHaveLength(0);
});

test('a RUNNING run with a still-valid FINAL is STATE_NOT_REPORTABLE', async () => {
  const s = await atFinal();
  const sf = path.join(s.dir, 'state.json');
  fs.writeFileSync(sf, JSON.stringify({ ...readJ(sf), status: 'RUNNING' }));
  expect(await report(s.id, 'success')).toMatchObject({ status: 'BLOCKED', reasons: ['STATE_NOT_REPORTABLE'] });
  expect(readPending('demo', 'prod')).toBeNull();
});

test('Review Focus 1: two requests approved in turn, the second is REQUEST_STALE with one history line', async () => {
  const s = await atFinal();
  const a = await sy('request', ...REPORT(s.id, 'success'));
  const b = await sy('request', ...REPORT(s.id, 'success'));
  answer(a);
  expect((await sy('approve', a.code as string)).status).toBe('DONE');
  answer(b);
  expect(await sy('approve', b.code as string)).toMatchObject({ status: 'BLOCKED', reasons: ['REQUEST_STALE'] });
  expect(reported()).toHaveLength(1);
});

test('report-deploy called directly is HUMAN_TTY_REQUIRED', async () => {
  const s = await atFinal();
  const out = await runMain(['report-deploy', '--run-id', s.id, '--result', 'success']);
  expect(out.code).toBe(3);
  expect(json(out.stdout).reasons).toEqual(['HUMAN_TTY_REQUIRED']);
  expect(status(s.id)).toBe('READY_FOR_DEPLOYMENT');
});

test('Ruling 13: delivery edited after FINAL: failed still reaches RECOVERY_REQUIRED', async () => {
  const s = await atFinal();
  const dd = deliveryDir(loadRun(s.id));
  const sh = fs.readdirSync(dd, { recursive: true }).map(String).find((n) => /\.(sh|ps1)$/.test(n))!;
  fs.appendFileSync(path.join(dd, sh), '\n# edited');
  const r = await report(s.id, 'failed');
  expect(r.status, JSON.stringify(r)).toBe('DONE');
  expect(status(s.id)).toBe('RECOVERY_REQUIRED');
  expect(readPending('demo', 'prod')?.result).toBe('failed');
});

test('Ruling 13: delivery edited after FINAL: unknown reaches UNKNOWN, success is still FINAL_GATE_STALE', async () => {
  const s = await atFinal();
  const dd = deliveryDir(loadRun(s.id));
  const sh = fs.readdirSync(dd, { recursive: true }).map(String).find((n) => /\.(sh|ps1)$/.test(n))!;
  fs.appendFileSync(path.join(dd, sh), '\n# edited');
  expect(await report(s.id, 'success')).toMatchObject({ status: 'BLOCKED', reasons: ['FINAL_GATE_STALE'] });
  expect((await report(s.id, 'unknown')).status).toBe('DONE');
  expect(status(s.id)).toBe('UNKNOWN');
});

test('Ruling 13: delivery folder gone: failed is requestable, success is not', async () => {
  const s = await atFinal();
  fs.rmSync(deliveryDir(loadRun(s.id)), { recursive: true, force: true });
  const bad = await sy('request', ...REPORT(s.id, 'success'));
  expect(JSON.stringify(bad)).toContain('APPROVAL_BEFORE_DELIVERY');
  expect((await report(s.id, 'failed')).status).toBe('DONE');
  expect(status(s.id)).toBe('RECOVERY_REQUIRED');
});

test('Ruling 13: failed from READY_FOR_DEPLOYMENT needs the reservation held by this run', async () => {
  const s = await atFinal();
  fs.rmSync(path.join(deploymentsDir(), 'demo', 'prod', 'reservation.json'));
  expect(await report(s.id, 'failed')).toMatchObject({ status: 'BLOCKED', reasons: ['FINAL_GATE_STALE'] });
  expect(status(s.id)).toBe('READY_FOR_DEPLOYMENT');
});
