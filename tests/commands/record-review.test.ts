import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { runMain } from '../../src/cli.js';
import { loadRun } from '../../src/core/run.js';
import { deliveryDir, deliveryFingerprint } from '../../src/deploy/delivery.js';
import { reviewValid } from '../../src/deploy/review.js';
import { readPending } from '../../src/deploy/records.js';
import { atVerified, sy } from '../helpers/after-deploy.js';
import { runAtG4 } from '../helpers/delivery.js';
import { json, tmp } from '../helpers/project.js';

vi.mock('../../src/core/tty.js', () => ({
  isInteractive: vi.fn(() => true),
  prompt: vi.fn(async () => ''),
  say: vi.fn(),
}));

let home: string;
let work: string;
const saved = process.env.SHIPYARD_HOME;

beforeEach(() => {
  home = tmp('shipyard-rr-home-');
  work = tmp('shipyard-rr-work-');
  process.env.SHIPYARD_HOME = home;
});
afterEach(() => {
  delete process.env.TEST_TGZ;
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const review = async (id: string, ...extra: string[]) => {
  const out = await runMain(['record-review', '--run-id', id, '--gate', 'release', '--approved-by', 'Reviewer', ...extra]);
  return { code: out.code, r: json(out.stdout) };
};
const reasons = (r: { reasons?: string[] }): string => (r.reasons ?? []).join('\n');
const bindNow = (id: string): string => deliveryFingerprint(deliveryDir(loadRun(id)))?.fingerprint ?? '';
const reviewFile = (dir: string) => path.join(dir, 'evidence', 'reviews', 'release.json');

async function prepared() {
  const s = await runAtG4({ home, work });
  const prep = json((await runMain(['deploy-prep', '--run-id', s.id])).stdout);
  expect(prep.status, JSON.stringify(prep)).toBe('PASS');
  return s;
}

test('before G5 the review is BLOCKED REVIEW_TOO_EARLY', async () => {
  const { id } = await runAtG4({ home, work });
  const { code, r } = await review(id, '--result', 'pass');
  expect(code).toBe(3);
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('REVIEW_TOO_EARLY');
});

test('a G5 that is still valid does not help when the run is no longer READY_FOR_DEPLOYMENT', async () => {
  const { id, dir } = await prepared();
  const sf = path.join(dir, 'state.json');
  const st = JSON.parse(fs.readFileSync(sf, 'utf8'));
  fs.writeFileSync(sf, JSON.stringify({ ...st, status: 'BLOCKED' }));
  const { code, r } = await review(id, '--result', 'pass');
  expect(code).toBe(3);
  expect(reasons(r)).toContain('REVIEW_TOO_EARLY');
  expect(fs.existsSync(reviewFile(dir))).toBe(false);
});

test('--gate final before VERIFIED is BLOCKED REVIEW_TOO_EARLY', async () => {
  const { id, dir } = await prepared();
  const out = await runMain(['record-review', '--run-id', id, '--gate', 'final', '--result', 'pass', '--approved-by', 'Reviewer']);
  expect(out.code).toBe(3);
  expect(reasons(json(out.stdout))).toContain('REVIEW_TOO_EARLY');
  expect(fs.existsSync(path.join(dir, 'evidence', 'reviews', 'final.json'))).toBe(false);
});

test('pass records a review bound to the delivery and reviewValid is empty', async () => {
  const { id, dir } = await prepared();
  const { code, r } = await review(id, '--result', 'pass');
  expect(code, JSON.stringify(r)).toBe(0);
  expect(r.status).toBe('PASS');
  const rec = JSON.parse(fs.readFileSync(reviewFile(dir), 'utf8'));
  expect(rec).toMatchObject({ run_id: id, gate: 'release', verdict: 'PASS', reviewer: 'Reviewer', bound_to: bindNow(id), findings: [] });
  expect(typeof rec.reviewed_at).toBe('string');
  expect(reviewValid(loadRun(id), 'release', bindNow(id))).toBe('');
});

test('no review yet is REVIEW_MISSING', async () => {
  const { id } = await prepared();
  expect(reviewValid(loadRun(id), 'release', bindNow(id))).toBe('REVIEW_MISSING');
});

test('fail records the verdict and reviewValid is REVIEW_FAILED', async () => {
  const { id } = await prepared();
  const { code, r } = await review(id, '--result', 'fail');
  expect(code, JSON.stringify(r)).toBe(0);
  expect(reviewValid(loadRun(id), 'release', bindNow(id))).toBe('REVIEW_FAILED');
});

test('editing the delivery after the review makes it REVIEW_STALE', async () => {
  const { id } = await prepared();
  expect((await review(id, '--result', 'pass')).code).toBe(0);
  const d = deliveryDir(loadRun(id));
  const doc = fs.readdirSync(d).find((f) => f.endsWith('.md'))!;
  fs.appendFileSync(path.join(d, doc), '\nextra line\n');
  expect(reviewValid(loadRun(id), 'release', bindNow(id))).toBe('REVIEW_STALE');
  fs.rmSync(d, { recursive: true, force: true });
  expect(reviewValid(loadRun(id), 'release', bindNow(id))).toBe('REVIEW_STALE');
});

test('findings from the verdict JSON are stored with secrets masked', async () => {
  const { id, dir } = await prepared();
  const vf = path.join(work, 'verdict.json');
  fs.writeFileSync(vf, JSON.stringify({ gate: 'release', verdict: 'FAIL', findings: ['04_deploy.md: step 3 shows password=hunter2 in clear', 'second line'] }));
  const { code, r } = await review(id, '--result', 'fail', '--path', vf);
  expect(code, JSON.stringify(r)).toBe(0);
  const rec = JSON.parse(fs.readFileSync(reviewFile(dir), 'utf8'));
  expect(rec.findings).toHaveLength(2);
  expect(rec.findings[0]).toContain('password=***');
  expect(JSON.stringify(rec)).not.toContain('hunter2');
});

test('a verdict JSON that disagrees with --result is BLOCKED REVIEW_VERDICT_MISMATCH', async () => {
  const { id, dir } = await prepared();
  const vf = path.join(work, 'verdict.json');
  fs.writeFileSync(vf, JSON.stringify({ gate: 'release', verdict: 'FAIL', findings: ['x'] }));
  const { code, r } = await review(id, '--result', 'pass', '--path', vf);
  expect(code).toBe(3);
  expect(reasons(r)).toContain('REVIEW_VERDICT_MISMATCH');
  expect(fs.existsSync(reviewFile(dir))).toBe(false);
});

test('--result must be pass or fail', async () => {
  const { id } = await prepared();
  const { code, r } = await review(id, '--result', 'maybe');
  expect(code).not.toBe(0);
  expect(r.status).not.toBe('PASS');
});

test.each(['null', '"text"', '[1]'])('a verdict file holding %s is rejected as unreadable, not a crash', async (body) => {
  const { id, dir } = await prepared();
  const vf = path.join(work, 'verdict.json');
  fs.writeFileSync(vf, body);
  const { code, r } = await review(id, '--result', 'pass', '--path', vf);
  expect(code).not.toBe(0);
  expect(JSON.stringify(r)).toContain('INVALID_ARGUMENT');
  expect(fs.existsSync(reviewFile(dir))).toBe(false);
});

const finalReview = (id: string, ...extra: string[]) =>
  sy('record-review', '--run-id', id, '--gate', 'final', '--approved-by', 'Reviewer', ...extra);

test('--gate final in VERIFIED is bound to pending.checklist_sha256', async () => {
  const s = await atVerified({ home, work });
  const r = await finalReview(s.id, '--result', 'pass');
  expect(r.status, JSON.stringify(r)).toBe('PASS');
  expect(r.gate).toBe('final');
  const sha = readPending('demo', 'prod')!.checklist_sha256;
  expect(sha).toMatch(/^[0-9a-f]{64}$/);
  const rec = JSON.parse(fs.readFileSync(path.join(s.dir, 'evidence', 'reviews', 'final.json'), 'utf8'));
  expect(rec).toMatchObject({ run_id: s.id, gate: 'final', verdict: 'PASS', reviewer: 'Reviewer', bound_to: sha, findings: [] });
  expect(reviewValid(loadRun(s.id), 'final', sha)).toBe('');
});

test('--gate final with a verdict file keeps findings and a FAIL verdict', async () => {
  const s = await atVerified({ home, work });
  const f = path.join(work, 'verdict.json');
  fs.writeFileSync(f, JSON.stringify({ verdict: 'FAIL', findings: ['page slow'] }));
  const r = await finalReview(s.id, '--result', 'fail', '--path', f);
  expect(r.status).toBe('PASS');
  expect(r.verdict).toBe('FAIL');
  expect(r.findings).toEqual(['page slow']);
  expect(reviewValid(loadRun(s.id), 'final', readPending('demo', 'prod')!.checklist_sha256!)).toBe('REVIEW_FAILED');
});
