import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { loadRun } from '../../src/core/run.js';
import { deploymentsDir } from '../../src/core/store.js';
import * as tty from '../../src/core/tty.js';
import { appendHistoryOnce, readPending } from '../../src/deploy/records.js';
import { baselineReason, readReservation } from '../../src/deploy/reservation.js';
import { atVerified, formal, sy } from '../helpers/after-deploy.js';
import { tmp } from '../helpers/project.js';

vi.mock('../../src/core/tty.js', () => ({
  isInteractive: vi.fn(() => true),
  prompt: vi.fn(async () => ''),
  say: vi.fn(),
}));

let home: string;
let work: string;
const saved = process.env.SHIPYARD_HOME;
beforeEach(() => {
  home = tmp('shipyard-fin-home-');
  work = tmp('shipyard-fin-work-');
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

const tdir = () => path.join(deploymentsDir(), 'demo', 'prod');
const status = (id: string) => loadRun(id).state.status;
const history = (): Record<string, unknown>[] => {
  const f = path.join(tdir(), 'history.jsonl');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};
const finalize = (id: string) => formal(['finalize', '--run-id', id]);
const review = (id: string, result = 'pass') =>
  sy('record-review', '--run-id', id, '--gate', 'final', '--result', result, '--approved-by', 'Reviewer');

test('without a final review: BLOCKED REVIEW_MISSING, nothing changes', async () => {
  const s = await atVerified({ home, work });
  const r = await finalize(s.id);
  expect(r.status).toBe('BLOCKED');
  expect(JSON.stringify(r)).toContain('REVIEW_MISSING');
  expect(status(s.id)).toBe('VERIFIED');
  expect(readPending('demo', 'prod')).not.toBeNull();
  expect(history().filter((h) => h.event === 'verified')).toHaveLength(0);
});

test('a FAIL final review: BLOCKED REVIEW_FAILED', async () => {
  const s = await atVerified({ home, work });
  await review(s.id, 'fail');
  const r = await finalize(s.id);
  expect(r.status).toBe('BLOCKED');
  expect(JSON.stringify(r)).toContain('REVIEW_FAILED');
  expect(status(s.id)).toBe('VERIFIED');
});

test('PASS: current.json, no pending, no reservation, one verified line, DEPLOYMENT_VERIFIED, phase 09 PASS', async () => {
  const s = await atVerified({ home, work });
  expect((await review(s.id)).status).toBe('PASS');
  const run = loadRun(s.id);
  const pkg = readPending('demo', 'prod')!.package_sha256;
  const r = await finalize(s.id);
  expect(r.status, JSON.stringify(r)).toBe('DONE');
  expect(status(s.id)).toBe('DEPLOYMENT_VERIFIED');
  const cur = JSON.parse(fs.readFileSync(path.join(tdir(), 'current.json'), 'utf8'));
  expect(cur).toMatchObject({ project_id: 'demo', target_id: 'prod', sha: run.task.target_sha, package_sha256: pkg, recorded_by: 'Alice' });
  expect(fs.existsSync(path.join(tdir(), 'pending.json'))).toBe(false);
  expect(fs.existsSync(path.join(tdir(), 'reservation.json'))).toBe(false);
  expect(history().filter((h) => h.event === 'verified')).toMatchObject([{ run_id: s.id, sha: run.task.target_sha, evidence_source: 'manual' }]);
  const st = JSON.parse(fs.readFileSync(path.join(s.dir, 'state.json'), 'utf8'));
  expect(st.phases['09_finalize'].status).toBe('PASS');
});

test('crash after the history line: finalize completes and keeps one verified line', async () => {
  const s = await atVerified({ home, work });
  expect((await review(s.id)).status).toBe('PASS');
  const run = loadRun(s.id);
  const p = readPending('demo', 'prod')!;
  appendHistoryOnce('demo', 'prod', 'verified', { run_id: s.id, sha: run.task.target_sha, package_sha256: p.package_sha256 });
  const r = await finalize(s.id);
  expect(r.status, JSON.stringify(r)).toBe('DONE');
  expect(status(s.id)).toBe('DEPLOYMENT_VERIFIED');
  expect(history().filter((h) => h.event === 'verified')).toHaveLength(1);
  expect(JSON.parse(fs.readFileSync(path.join(tdir(), 'current.json'), 'utf8')).sha).toBe(run.task.target_sha);
  expect(readReservation('demo', 'prod')).toBeNull();
});

test('crash after pending was removed: resume releases and completes without a second line or a review check', async () => {
  const s = await atVerified({ home, work });
  expect((await review(s.id)).status).toBe('PASS');
  const run = loadRun(s.id);
  const p = readPending('demo', 'prod')!;
  appendHistoryOnce('demo', 'prod', 'verified', { run_id: s.id, sha: run.task.target_sha, package_sha256: p.package_sha256 });
  fs.writeFileSync(path.join(tdir(), 'current.json'), JSON.stringify({ project_id: 'demo', target_id: 'prod', sha: run.task.target_sha }));
  fs.rmSync(path.join(tdir(), 'pending.json'));
  fs.rmSync(path.join(s.dir, 'evidence', 'reviews', 'final.json'));
  const r = await finalize(s.id);
  expect(r.status, JSON.stringify(r)).toBe('DONE');
  expect(status(s.id)).toBe('DEPLOYMENT_VERIFIED');
  expect(history().filter((h) => h.event === 'verified')).toHaveLength(1);
  expect(readReservation('demo', 'prod')).toBeNull();
});

test('a new run on the target takes the finalized sha as its baseline', async () => {
  const s = await atVerified({ home, work });
  expect((await review(s.id)).status).toBe('PASS');
  const sha = loadRun(s.id).task.target_sha!;
  expect((await finalize(s.id)).status).toBe('DONE');
  expect(baselineReason('demo', 'prod', { task: { baseline_sha: sha } } as never)).toBeNull();
  expect(baselineReason('demo', 'prod', { task: { baseline_sha: 'b'.repeat(40) } } as never)).not.toBeNull();
});

test('A1: --note is stored on the verified line', async () => {
  const s = await atVerified({ home, work });
  expect((await review(s.id)).status).toBe('PASS');
  const r = await formal(['finalize', '--run-id', s.id, '--note', 'go-live ok']);
  expect(r.status, JSON.stringify(r)).toBe('DONE');
  expect(history().find((h) => h.event === 'verified')).toMatchObject({ note: 'go-live ok' });
});
