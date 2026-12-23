import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { loadRun } from '../../src/core/run.js';
import { deploymentsDir } from '../../src/core/store.js';
import * as tty from '../../src/core/tty.js';
import { sha256File } from '../../src/core/hash.js';
import { readPending } from '../../src/deploy/records.js';
import { readReservation } from '../../src/deploy/reservation.js';
import { atFinal, atVerified, filledChecklist, formal, sy } from '../helpers/after-deploy.js';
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
  home = tmp('shipyard-rec-home-');
  work = tmp('shipyard-rec-work-');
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
const readJ = (p: string) => JSON.parse(fs.readFileSync(p, 'utf8'));

async function atRecoveryRequired() {
  const s = await atFinal({ home, work });
  expect((await formal(['report-deploy', '--run-id', s.id, '--result', 'failed'])).status).toBe('DONE');
  expect(status(s.id)).toBe('RECOVERY_REQUIRED');
  return s;
}
async function atPlanReady() {
  const s = await atRecoveryRequired();
  const r = await sy('recover-plan', '--run-id', s.id);
  expect(r.status, JSON.stringify(r)).toBe('DONE');
  return s;
}
let n = 0;
const file = (id: string, over: Record<string, Record<string, unknown>> = {}, drop: string[] = []) => {
  const f = path.join(work, `rec-${n++}.json`);
  fs.writeFileSync(f, JSON.stringify(filledChecklist(id, over, drop)));
  return f;
};
const recover = (id: string, result: string, f?: string, note?: string) =>
  formal(['report-recovery', '--run-id', id, '--result', result, ...(f ? ['--path', f] : []), ...(note ? ['--note', note] : [])]);

test('recover-plan from RECOVERY_REQUIRED writes the plan and its hash', async () => {
  const s = await atRecoveryRequired();
  const r = await sy('recover-plan', '--run-id', s.id);
  expect(r).toMatchObject({ status: 'DONE', state: 'RECOVERY_PLAN_READY' });
  const plan = path.join(s.dir, 'recovery', 'recovery-plan.md');
  expect(fs.existsSync(plan)).toBe(true);
  const rec = readJ(path.join(s.dir, 'recovery', 'plan.json'));
  expect(rec).toMatchObject({ run_id: s.id, sha256: sha256File(plan) });
  expect(rec.generated_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  expect(status(s.id)).toBe('RECOVERY_PLAN_READY');
  const md = fs.readFileSync(plan, 'utf8');
  expect(md).toContain(readJ(path.join(tdir(), 'current.json')).sha);
  expect(md).toContain(loadRun(s.id).task.target_sha!);
  expect(md).toContain('nightly');
  expect(md).toContain('restorable');
  expect(md).toContain('90_rollback.sh');
  expect(md).not.toContain('.ps1');
  for (const w of ['Rolled back', 'Failed', 'Unknown', 'new fix version']) expect(md).toContain(w);
});

test('recover-plan from VERIFIED is BLOCKED STATE_NOT_RECOVERABLE', async () => {
  const s = await atVerified({ home, work });
  const r = await sy('recover-plan', '--run-id', s.id);
  expect(r.status).toBe('BLOCKED');
  expect(JSON.stringify(r)).toContain('STATE_NOT_RECOVERABLE');
  expect(status(s.id)).toBe('VERIFIED');
});

test('rolled-back with all PASS: ROLLED_BACK_VERIFIED, pending and reservation gone, current.json unchanged', async () => {
  const s = await atPlanReady();
  const currentBefore = fs.readFileSync(path.join(tdir(), 'current.json'), 'utf8');
  const r = await recover(s.id, 'rolled-back', file(s.id));
  expect(r.status, JSON.stringify(r)).toBe('DONE');
  expect(status(s.id)).toBe('ROLLED_BACK_VERIFIED');
  expect(readPending('demo', 'prod')).toBeNull();
  expect(readReservation('demo', 'prod')).toBeNull();
  expect(fs.readFileSync(path.join(tdir(), 'current.json'), 'utf8')).toBe(currentBefore);
  expect(history().filter((h) => h.event === 'rolled-back-verified')).toMatchObject([{ run_id: s.id, evidence_source: 'manual' }]);
  expect(readJ(path.join(s.dir, 'state.json')).phases['09_recover'].status).toBe('PASS');
});

test('rolled-back with site-available missing: BLOCKED, state unchanged', async () => {
  const s = await atPlanReady();
  const r = await recover(s.id, 'rolled-back', file(s.id, {}, ['site-available']));
  expect(r.status).toBe('BLOCKED');
  expect(JSON.stringify(r)).toContain('CHECKLIST_INCOMPLETE');
  expect(status(s.id)).toBe('RECOVERY_PLAN_READY');
  expect(readPending('demo', 'prod')).not.toBeNull();
  expect(readReservation('demo', 'prod')).not.toBeNull();
});

test('rolled-back with a FAIL item: BLOCKED CHECKLIST_NOT_ALL_PASS', async () => {
  const s = await atPlanReady();
  const r = await recover(s.id, 'rolled-back', file(s.id, { 'site-available': { verdict: 'FAIL' } }));
  expect(r.status).toBe('BLOCKED');
  expect(JSON.stringify(r)).toContain('CHECKLIST_NOT_ALL_PASS');
  expect(status(s.id)).toBe('RECOVERY_PLAN_READY');
});

test('failed keeps the reservation; a second plan and a second failure are both recorded', async () => {
  const s = await atPlanReady();
  const f = file(s.id, { 'site-available': { verdict: 'FAIL' } });
  const r = await recover(s.id, 'failed', f, 'restore did not work');
  expect(r.status, JSON.stringify(r)).toBe('DONE');
  expect(status(s.id)).toBe('RECOVERY_FAILED');
  expect(readReservation('demo', 'prod')?.run_id).toBe(s.id);
  expect(readPending('demo', 'prod')).not.toBeNull();
  expect(history().filter((h) => String(h.event).startsWith('recovery-failed'))).toHaveLength(1);

  const again = await sy('recover-plan', '--run-id', s.id);
  expect(again).toMatchObject({ status: 'DONE', state: 'RECOVERY_PLAN_READY' });
  const r2 = await recover(s.id, 'unknown', file(s.id, { 'site-available': { verdict: 'PENDING', evidence: '' } }));
  expect(r2.status, JSON.stringify(r2)).toBe('DONE');
  expect(status(s.id)).toBe('RECOVERY_FAILED');
  expect(history().filter((h) => String(h.event).startsWith('recovery-failed'))).toHaveLength(2);
});

test('the plan file edited after the request: REQUEST_STALE', async () => {
  const s = await atPlanReady();
  const req = await sy('request', 'report-recovery', '--run-id', s.id, '--result', 'rolled-back', '--path', file(s.id));
  expect(req.status).toBe('NEED_USER');
  fs.appendFileSync(path.join(s.dir, 'recovery', 'recovery-plan.md'), '\nedited\n');
  vi.mocked(tty.prompt).mockReset();
  vi.mocked(tty.prompt).mockResolvedValueOnce(req.fingerprint8 as string).mockResolvedValueOnce('Alice');
  const r = await sy('approve', req.code as string);
  expect(r.status).toBe('BLOCKED');
  expect(JSON.stringify(r)).toContain('REQUEST_STALE');
  expect(status(s.id)).toBe('RECOVERY_PLAN_READY');
});

test('superseded with a note: SUPERSEDED, history superseded, pending and reservation gone', async () => {
  const s = await atPlanReady();
  const r = await recover(s.id, 'superseded', undefined, 'fix version 1.2.1 replaces it');
  expect(r.status, JSON.stringify(r)).toBe('DONE');
  expect(status(s.id)).toBe('SUPERSEDED');
  expect(readPending('demo', 'prod')).toBeNull();
  expect(readReservation('demo', 'prod')).toBeNull();
  expect(history().filter((h) => h.event === 'superseded')).toMatchObject([
    { run_id: s.id, failed_sha: loadRun(s.id).task.target_sha, by: 'Alice', note: 'fix version 1.2.1 replaces it' },
  ]);
});

test('report-recovery outside RECOVERY_PLAN_READY is BLOCKED', async () => {
  const s = await atRecoveryRequired();
  const r = await recover(s.id, 'rolled-back', file(s.id));
  expect(r.status).toBe('BLOCKED');
  expect(status(s.id)).toBe('RECOVERY_REQUIRED');
});

const rollbackTemplate = (s: { dir: string }) => readJ(path.join(s.dir, 'recovery', 'rollback-checklist.template.json'));
const rollbackFile = (s: { id: string; dir: string }, over: Record<string, Record<string, unknown>> = {}, drop: string[] = []) => {
  const tpl = rollbackTemplate(s);
  const f = path.join(work, `rb-${n++}.json`);
  fs.writeFileSync(
    f,
    JSON.stringify({
      ...tpl,
      verified_by: 'Alice',
      items: tpl.items.filter((i: { id: string }) => !drop.includes(i.id)).map((i: { id: string }) => ({ ...i, verdict: 'PASS', evidence: 'saw it', ...over[i.id] })),
    }),
  );
  return f;
};

test('Ruling 11: recover-plan writes the rollback checklist template with the previous sha', async () => {
  const s = await atPlanReady();
  const tpl = rollbackTemplate(s);
  expect(tpl).toMatchObject({ run_id: s.id, target_id: 'prod' });
  expect(tpl.items.map((i: { id: string }) => i.id)).toEqual(['version-identity', 'site-available']);
  for (const i of tpl.items) expect(i).toMatchObject({ phase: 'immediate', verdict: 'PENDING', evidence: '' });
  const prev = readJ(path.join(tdir(), 'current.json')).sha as string;
  expect(tpl.items[0].how).toContain(prev.slice(0, 8));
  expect(tpl.items[0].how).not.toContain(loadRun(s.id).task.target_sha!.slice(0, 8));
  const md = fs.readFileSync(path.join(s.dir, 'recovery', 'recovery-plan.md'), 'utf8');
  expect(md).toContain('rollback-checklist.template.json');
});

test('Ruling 11: rolled-back with only the rollback template items PASS is accepted (delivery smoke items are not required)', async () => {
  const s = await atPlanReady();
  const r = await recover(s.id, 'rolled-back', rollbackFile(s));
  expect(r.status, JSON.stringify(r)).toBe('DONE');
  expect(status(s.id)).toBe('ROLLED_BACK_VERIFIED');
  expect(fs.existsSync(path.join(s.dir, 'evidence', 'recovery', 'rollback-checklist.json'))).toBe(true);
});

test('Ruling 11: rolled-back refuses another run_id, a missing item, a secret and a FAIL item', async () => {
  const s = await atPlanReady();
  const other = rollbackFile(s);
  fs.writeFileSync(other, JSON.stringify({ ...readJ(other), run_id: 'other' }));
  expect(JSON.stringify(await recover(s.id, 'rolled-back', other))).toContain('CHECKLIST_INVALID');
  expect(JSON.stringify(await recover(s.id, 'rolled-back', rollbackFile(s, {}, ['version-identity'])))).toContain('CHECKLIST_INCOMPLETE');
  expect(JSON.stringify(await recover(s.id, 'rolled-back', rollbackFile(s, { 'site-available': { evidence: 'password=Hunter2xyz' } })))).toContain('CHECKLIST_SECRET_FOUND');
  expect(JSON.stringify(await recover(s.id, 'rolled-back', rollbackFile(s, { 'site-available': { verdict: 'FAIL' } })))).toContain('CHECKLIST_NOT_ALL_PASS');
  expect(status(s.id)).toBe('RECOVERY_PLAN_READY');
});

test('Ruling 11: with no verified version recorded, the template names "the version before this deploy"', async () => {
  const s = await atFinal({ home, work });
  fs.rmSync(path.join(tdir(), 'current.json'));
  expect((await formal(['report-deploy', '--run-id', s.id, '--result', 'failed'])).status).toBe('DONE');
  expect((await sy('recover-plan', '--run-id', s.id)).status).toBe('DONE');
  expect(rollbackTemplate(s).items[0].how).toContain('before this deploy');
});

test('Ruling 16: report-recovery failed|unknown works without --path; attempts are still counted', async () => {
  const s = await atPlanReady();
  expect((await recover(s.id, 'failed', undefined, 'could not restore')).status).toBe('DONE');
  expect(status(s.id)).toBe('RECOVERY_FAILED');
  expect((await sy('recover-plan', '--run-id', s.id)).status).toBe('DONE');
  expect((await recover(s.id, 'unknown')).status).toBe('DONE');
  expect(history().filter((h) => String(h.event).startsWith('recovery-failed'))).toHaveLength(2);
});

test('Ruling 16: rolled-back still needs --path', async () => {
  const s = await atPlanReady();
  const req = await sy('request', 'report-recovery', '--run-id', s.id, '--result', 'rolled-back');
  expect(req.code).toBe('INVALID_ARGUMENT');
});
