import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { runMain } from '../../src/cli.js';
import { gateValid } from '../../src/core/gates.js';
import { loadRun, saveTask } from '../../src/core/run.js';
import { deploymentsDir, writeJsonAtomic } from '../../src/core/store.js';
import { deliveryDir, deliveryFingerprint } from '../../src/deploy/delivery.js';
import { readReservation } from '../../src/deploy/reservation.js';
import { runbookState } from '../../src/deploy/runbook.js';
import { putRunbook, runAtG4, runbookFor } from '../helpers/delivery.js';
import { json, tmp } from '../helpers/project.js';

let home: string;
let work: string;
const saved = process.env.SHIPYARD_HOME;

beforeEach(() => {
  home = tmp('shipyard-fg-home-');
  work = tmp('shipyard-fg-work-');
  process.env.SHIPYARD_HOME = home;
});
afterEach(() => {
  delete process.env.TEST_TGZ;
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const readJ = (p: string) => JSON.parse(fs.readFileSync(p, 'utf8'));
const final = async (id: string) => {
  const out = await runMain(['final-gate', '--run-id', id]);
  return { code: out.code, r: json(out.stdout) };
};
const codes = (r: { reasons?: string[] }): string[] => (r.reasons ?? []).map((x) => x.split(':')[0]!);

interface Piece {
  review?: boolean;
  approval?: boolean | Record<string, unknown>;
  backup?: boolean | Record<string, unknown>;
}

/** deploy-prep PASS, then the review, deploy approval and backup records written for the delivery now on disk. */
async function ready(p: Piece = {}, over: { runbook?: Record<string, unknown> } = {}) {
  const s = await runAtG4({ home, work, ...over });
  const prep = json((await runMain(['deploy-prep', '--run-id', s.id])).stdout);
  expect(prep.status, JSON.stringify(prep)).toBe('PASS');
  const run = loadRun(s.id);
  const fp = deliveryFingerprint(deliveryDir(run))!.fingerprint;
  const g5 = readJ(path.join(s.dir, 'evidence', 'gates', 'G5.json'));
  if (p.review !== false) {
    const rv = json((await runMain(['record-review', '--run-id', s.id, '--gate', 'release', '--result', 'pass', '--approved-by', 'Reviewer'])).stdout);
    expect(rv.status).toBe('PASS');
  }
  if (p.approval !== false) {
    const at = Date.now();
    writeJsonAtomic(path.join(s.dir, 'approvals', 'deploy-prod.json'), {
      run_id: s.id, action: 'deploy', target_id: 'prod', package_fingerprint: g5.detail.package_fingerprint, delivery_fingerprint: fp,
      approved_by: 'Alice', approved_at: new Date(at).toISOString(), expires_at: new Date(at + 24 * 3600 * 1000).toISOString(), note: '',
      ...(typeof p.approval === 'object' ? p.approval : {}),
    });
  }
  if (p.backup !== false) {
    writeJsonAtomic(path.join(s.dir, 'approvals', 'backup-prod.json'), {
      run_id: s.id, target_id: 'prod', backup_ref: 'nightly', items: ['program'], restorable: 'yes', verified_by: 'Alice', recorded_at: new Date().toISOString(),
      ...(typeof p.backup === 'object' ? p.backup : {}),
    });
  }
  return s;
}

const reservationFile = () => path.join(deploymentsDir(), 'demo', 'prod', 'reservation.json');

test('all records valid: PASS, reservation written, FINAL valid, expiry shown', async () => {
  const s = await ready();
  const { code, r } = await final(s.id);
  expect(code, JSON.stringify(r)).toBe(0);
  expect(r.status).toBe('PASS');
  const approval = readJ(path.join(s.dir, 'approvals', 'deploy-prod.json'));
  expect(r.expires_at).toBe(approval.expires_at);
  expect(String(r.note)).toContain(approval.expires_at);
  expect(String(r.note)).toContain('does not deploy');
  expect(readJ(reservationFile())).toMatchObject({ run_id: s.id, delivery_fingerprint: r.delivery_fingerprint });
  expect(readReservation('demo', 'prod')?.run_id).toBe(s.id);
  expect(gateValid(loadRun(s.id), 'FINAL').valid).toBe(true);
});

test.each([
  ['no review', { review: false }, ['REVIEW_MISSING']],
  ['no approval', { approval: false }, ['APPROVAL_MISSING']],
  ['no backup', { backup: false }, ['BACKUP_MISSING']],
  ['approval of another run', { approval: { run_id: 'other' } }, ['APPROVAL_FOR_OTHER_RUN']],
  ['approval of another package', { approval: { package_fingerprint: 'x' } }, ['APPROVAL_FOR_OTHER_PACKAGE']],
  ['approval expired', { approval: { expires_at: '2020-01-01T00:00:00Z' } }, ['APPROVAL_EXPIRED']],
  ['backup not restorable', { backup: { restorable: 'unknown' } }, ['BACKUP_NOT_RESTORABLE']],
] as [string, Piece, string[]][])('%s alone is BLOCKED with exactly its reason', async (_n, piece, expected) => {
  const s = await ready(piece);
  const { code, r } = await final(s.id);
  expect(code).toBe(3);
  expect(r.status).toBe('BLOCKED');
  expect(codes(r)).toEqual(expected);
  expect(fs.existsSync(reservationFile())).toBe(false);
  expect(readJ(path.join(s.dir, 'evidence', 'gates', 'FINAL.json')).status).toBe('BLOCKED');
  expect(loadRun(s.id).state.status).toBe('READY_FOR_DEPLOYMENT');
});

test('a failed review is REVIEW_FAILED', async () => {
  const s = await ready({ review: false });
  await runMain(['record-review', '--run-id', s.id, '--gate', 'release', '--result', 'fail', '--approved-by', 'Reviewer']);
  expect(codes((await final(s.id)).r)).toEqual(['REVIEW_FAILED']);
});

test('a backup that lacks a required item is BACKUP_INCOMPLETE: <item>', async () => {
  const s = await ready({ backup: { items: ['program'] } }, { runbook: runbookFor('prod', { backup_items: ['program', 'config'] }) });
  const { r } = await final(s.id);
  expect(r.reasons).toEqual([expect.stringMatching(/^BACKUP_INCOMPLETE: .*config/)]);
});

test('Review Focus 1: a delivery file edited after approval is DELIVERY_CHANGED and APPROVAL_FOR_OTHER_DELIVERY', async () => {
  const s = await ready();
  const dd = deliveryDir(loadRun(s.id));
  const f = fs.readdirSync(dd).find((n) => /^04_.*\.md$/.test(n))!;
  fs.appendFileSync(path.join(dd, f), '\nedited');
  const { code, r } = await final(s.id);
  expect(code).toBe(3);
  const c = codes(r);
  expect(c).toContain('DELIVERY_CHANGED');
  expect(c).toContain('APPROVAL_FOR_OTHER_DELIVERY');
  expect(c).toContain('REVIEW_STALE');
  expect(fs.existsSync(reservationFile())).toBe(false);
});

test('a run that is not READY_FOR_DEPLOYMENT reports STATE', async () => {
  const s = await ready();
  const sf = path.join(s.dir, 'state.json');
  fs.writeFileSync(sf, JSON.stringify({ ...readJ(sf), status: 'BLOCKED' }));
  expect(codes((await final(s.id)).r)).toContain('STATE');
});

test('an open deployment and a changed baseline are reported', async () => {
  const s = await ready();
  writeJsonAtomic(path.join(deploymentsDir(), 'demo', 'prod', 'pending.json'), { run_id: 'x' });
  writeJsonAtomic(path.join(deploymentsDir(), 'demo', 'prod', 'current.json'), { sha: 'c'.repeat(40) });
  const c = codes((await final(s.id)).r);
  expect(c).toContain('DEPLOYMENT_UNVERIFIED');
  expect(c).toContain('BASELINE_CHANGED');
});

test('a second run on the reserved target: its deploy-prep and final-gate are TARGET_RESERVED', async () => {
  const first = await ready();
  expect((await final(first.id)).r.status).toBe('PASS');
  const work2 = tmp('shipyard-fg-work2-');
  try {
    const second = await runAtG4({ home, work: work2 });
    const prep = json((await runMain(['deploy-prep', '--run-id', second.id])).stdout);
    expect(prep.status).toBe('BLOCKED');
    expect(prep.reasons).toEqual([expect.stringContaining('TARGET_RESERVED')]);
    const { r } = await final(second.id);
    expect(r.status).toBe('BLOCKED');
    expect(codes(r)).toContain('TARGET_RESERVED');
    expect(readReservation('demo', 'prod')?.run_id).toBe(first.id);
  } finally {
    fs.rmSync(work2, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('final-gate twice on the same run is PASS both times with one reservation', async () => {
  const s = await ready();
  expect((await final(s.id)).r.status).toBe('PASS');
  expect((await final(s.id)).r.status).toBe('PASS');
  expect(fs.readdirSync(path.dirname(reservationFile())).filter((n) => n.startsWith('reservation'))).toEqual(['reservation.json']);
  expect(readReservation('demo', 'prod')?.run_id).toBe(s.id);
});

test('editing a script after FINAL PASS makes FINAL invalid', async () => {
  const s = await ready();
  expect((await final(s.id)).r.status).toBe('PASS');
  const dd = deliveryDir(loadRun(s.id));
  const sh = fs.readdirSync(dd, { recursive: true }).map(String).find((n) => /\.(sh|ps1)$/.test(n))!;
  fs.appendFileSync(path.join(dd, sh), '\n# edited');
  expect(gateValid(loadRun(s.id), 'FINAL').valid).toBe(false);
});

test('a deleted delivery folder is BLOCKED DELIVERY_CHANGED without an exception', async () => {
  const s = await ready();
  fs.rmSync(deliveryDir(loadRun(s.id)), { recursive: true, force: true });
  const { code, r } = await final(s.id);
  expect(code).toBe(3);
  expect(codes(r)).toContain('DELIVERY_CHANGED');
});

test('an unparseable expires_at is APPROVAL_EXPIRED', async () => {
  const s = await ready({ approval: { expires_at: 'soon' } });
  expect(codes((await final(s.id)).r)).toEqual(['APPROVAL_EXPIRED']);
});

test("restorable 'no' is BACKUP_NOT_RESTORABLE", async () => {
  const s = await ready({ backup: { restorable: 'no' } });
  expect(codes((await final(s.id)).r)).toEqual(['BACKUP_NOT_RESTORABLE']);
});

test('the second PASS keeps the reservation run_id and delivery_fingerprint', async () => {
  const s = await ready();
  await final(s.id);
  const before = readJ(reservationFile());
  expect((await final(s.id)).r.status).toBe('PASS');
  const after = readJ(reservationFile());
  expect(after.run_id).toBe(before.run_id);
  expect(after.delivery_fingerprint).toBe(before.delivery_fingerprint);
});

test('a missing runbook adds RUNBOOK_MISSING instead of treating required items as empty', async () => {
  const s = await ready();
  fs.rmSync(path.join(home, 'projects', 'demo', 'runbooks'), { recursive: true, force: true });
  expect(codes((await final(s.id)).r)).toContain('RUNBOOK_MISSING');
});

test('a run without a target records FINAL BLOCKED', async () => {
  const s = await ready();
  const run = loadRun(s.id);
  run.task.deployment_target_id = null;
  saveTask(run);
  const { r } = await final(s.id);
  expect(codes(r)).toEqual(['NO_TARGET']);
  expect(readJ(path.join(s.dir, 'evidence', 'gates', 'FINAL.json')).status).toBe('BLOCKED');
});

test('an approval for another package than G5 recorded is APPROVAL_FOR_OTHER_PACKAGE', async () => {
  const s = await ready({ approval: { package_fingerprint: 'not-the-g5-one' } });
  expect(codes((await final(s.id)).r)).toEqual(['APPROVAL_FOR_OTHER_PACKAGE']);
});

// ---------------------------------------------------------------- final fix wave: backup items bind to the G5 runbook

test('G5 records the runbook hash and backup items', async () => {
  const s = await ready({}, { runbook: runbookFor('prod', { backup_items: ['program', 'config'] }) });
  const g5 = readJ(path.join(s.dir, 'evidence', 'gates', 'G5.json'));
  expect(g5.detail.backup_items).toEqual(['program', 'config']);
  expect(g5.detail.runbook_sha256).toBe(runbookState('demo', 'prod').sha256);
});

test('a runbook edited to fewer backup items without reconfirming is RUNBOOK_CHANGED and still BACKUP_INCOMPLETE for G5 items', async () => {
  const s = await ready({ backup: { items: ['program', 'config'] } }, { runbook: runbookFor('prod', { backup_items: ['program', 'config', 'database'] }) });
  const file = runbookState('demo', 'prod').path;
  fs.writeFileSync(file, JSON.stringify(runbookFor('prod', { backup_items: ['program', 'config'] }), null, 2));
  const { code, r } = await final(s.id);
  expect(code).toBe(3);
  expect(codes(r)).toContain('RUNBOOK_CHANGED');
  expect(r.reasons).toContainEqual(expect.stringMatching(/^BACKUP_INCOMPLETE: .*database/));
});

test('a runbook reconfirmed with another hash after deploy-prep is RUNBOOK_CHANGED', async () => {
  const s = await ready({}, { runbook: runbookFor('prod', { backup_items: ['program'] }) });
  putRunbook('prod', runbookFor('prod', { backup_items: ['program'], rehearsal: ['node -e "process.exit(1)"'] }));
  expect(runbookState('demo', 'prod').confirmed).toBe(true);
  expect(codes((await final(s.id)).r)).toEqual(['RUNBOOK_CHANGED']);
});

test('a G5 record without runbook_sha256 and backup_items (older record) is RUNBOOK_CHANGED', async () => {
  const s = await ready();
  const gf = path.join(s.dir, 'evidence', 'gates', 'G5.json');
  const g5 = readJ(gf);
  delete g5.detail.runbook_sha256;
  delete g5.detail.backup_items;
  fs.writeFileSync(gf, JSON.stringify(g5));
  const c = codes((await final(s.id)).r);
  expect(c).toContain('RUNBOOK_CHANGED');
});
