import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { runMain } from '../../src/cli.js';
import { sha256File } from '../../src/core/hash.js';
import { loadRun } from '../../src/core/run.js';
import { deploymentsDir } from '../../src/core/store.js';
import * as tty from '../../src/core/tty.js';
import { readPending } from '../../src/deploy/records.js';
import { atFinal, filledChecklist, sy, templatePath } from '../helpers/after-deploy.js';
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
  home = tmp('shipyard-rv-home-');
  work = tmp('shipyard-rv-work-');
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

const readJ = (p: string) => JSON.parse(fs.readFileSync(p, 'utf8'));
const status = (id: string) => loadRun(id).state.status;
const history = (): Record<string, unknown>[] => {
  const f = path.join(deploymentsDir(), 'demo', 'prod', 'history.jsonl');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};
async function formal(args: string[]) {
  const req = await sy('request', ...args);
  expect(req.status, JSON.stringify(req)).toBe('NEED_USER');
  promptMock.mockReset();
  promptMock.mockResolvedValueOnce(req.fingerprint8 as string).mockResolvedValueOnce('Alice');
  return sy('approve', req.code as string);
}
const reportDeploy = (id: string, result: string) => formal(['report-deploy', '--run-id', id, '--result', result]);
let n = 0;
async function verify(id: string, result: string, body?: unknown) {
  const args = ['report-verify', '--run-id', id, '--result', result];
  if (body !== undefined) {
    const f = path.join(work, `filled-${n++}.json`);
    fs.writeFileSync(f, JSON.stringify(body));
    args.push('--path', f);
  }
  return formal(args);
}
async function deployed() {
  const s = await atFinal({ home, work });
  expect((await reportDeploy(s.id, 'success')).status).toBe('DONE');
  expect(status(s.id)).toBe('DEPLOYED_PENDING_VERIFY');
  return s;
}
const addFollowUp = (id: string) => {
  const tpl = readJ(templatePath(id));
  tpl.items.push({ id: 'next-day', phase: 'follow-up', how: 'check next day', verdict: 'PENDING', evidence: '' });
  fs.writeFileSync(templatePath(id), JSON.stringify(tpl));
};

test('all PASS: VERIFIED, checklist copied, sha recorded, one verified-checks line with manual evidence', async () => {
  const s = await deployed();
  const body = filledChecklist(s.id);
  const r = await verify(s.id, 'pass', body);
  expect(r.status, JSON.stringify(r)).toBe('DONE');
  expect(r.result).toMatchObject({ state: 'VERIFIED' });
  expect(status(s.id)).toBe('VERIFIED');
  const copy = path.join(s.dir, 'evidence', 'verify', 'checklist.json');
  expect(readJ(copy)).toEqual(body);
  const pending = readPending('demo', 'prod')!;
  expect(pending.checklist_sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(readJ(path.join(s.dir, 'state.json')).phases['08_verify'].status).toBe('PASS');
  const lines = history().filter((h) => h.event === 'verified-checks');
  expect(lines).toMatchObject([{ run_id: s.id, evidence_source: 'manual', checklist_sha256: pending.checklist_sha256 }]);
});

test('the saved copy has the same sha256 as pending.checklist_sha256', async () => {
  const s = await deployed();
  expect((await verify(s.id, 'pass', filledChecklist(s.id))).status).toBe('DONE');
  const copy = path.join(s.dir, 'evidence', 'verify', 'checklist.json');
  expect(sha256File(copy)).toBe(readPending('demo', 'prod')?.checklist_sha256);
});

test('a blocked refusal lists every reason and names every offending item id', async () => {
  const s = await deployed();
  const r = await verify(s.id, 'pass', filledChecklist(s.id, {
    'version-identity': { evidence: '' },
    'site-available': { verdict: 'PENDING', evidence: '' },
  }));
  expect(r.status).toBe('BLOCKED');
  expect(r.reasons).toEqual(['EVIDENCE_MISSING', 'IMMEDIATE_CHECKS_OPEN']);
  expect(r.details).toEqual({ EVIDENCE_MISSING: ['version-identity'], IMMEDIATE_CHECKS_OPEN: ['site-available'] });
  const text = (r.problems as string[]).join(' | ');
  expect(text).toContain('version-identity');
  expect(text).toContain('site-available');
  expect(status(s.id)).toBe('DEPLOYED_PENDING_VERIFY');
});

test('follow-up open: WAITING_FOLLOW_UP with open items, no verified-checks line; second report with it PASS is VERIFIED', async () => {
  const s = await deployed();
  addFollowUp(s.id);
  const first = await verify(s.id, 'pass', filledChecklist(s.id, { 'next-day': { verdict: 'PENDING', evidence: '' } }));
  expect(first.status, JSON.stringify(first)).toBe('NEED_USER'); // Ruling 15 (was DONE)
  expect(first.result).toMatchObject({ state: 'WAITING_FOLLOW_UP', open_items: ['next-day'] });
  expect(status(s.id)).toBe('WAITING_FOLLOW_UP');
  expect(history().filter((h) => h.event === 'verified-checks')).toHaveLength(0);
  const second = await verify(s.id, 'pass', filledChecklist(s.id));
  expect(second.status, JSON.stringify(second)).toBe('DONE');
  expect(status(s.id)).toBe('VERIFIED');
  expect(history().filter((h) => h.event === 'verified-checks')).toHaveLength(1);
});

test('one FAIL item: RECOVERY_REQUIRED, phase 08 FAIL, verify_failed_at, verify-failed history', async () => {
  const s = await deployed();
  const r = await verify(s.id, 'pass', filledChecklist(s.id, { 'site-available': { verdict: 'FAIL', evidence: 'error page' } }));
  expect(r.status, JSON.stringify(r)).toBe('DONE');
  expect(status(s.id)).toBe('RECOVERY_REQUIRED');
  expect(readJ(path.join(s.dir, 'state.json')).phases['08_verify'].status).toBe('FAIL');
  expect(readPending('demo', 'prod')?.verify_failed_at).toBeTruthy();
  expect(history().filter((h) => h.event === 'verify-failed')).toMatchObject([{ failed: ['site-available'] }]);
});

test('--result fail without a path: RECOVERY_REQUIRED', async () => {
  const s = await deployed();
  expect((await verify(s.id, 'fail')).status).toBe('DONE');
  expect(status(s.id)).toBe('RECOVERY_REQUIRED');
  expect(readPending('demo', 'prod')?.verify_failed_at).toBeTruthy();
});

test('incomplete checklist: BLOCKED, state unchanged, nothing written', async () => {
  const s = await deployed();
  const r = await verify(s.id, 'pass', filledChecklist(s.id, {}, ['site-available']));
  expect(r).toMatchObject({ status: 'BLOCKED', reasons: ['CHECKLIST_INCOMPLETE'] });
  expect(status(s.id)).toBe('DEPLOYED_PENDING_VERIFY');
  expect(readPending('demo', 'prod')?.checklist_sha256).toBeUndefined();
  expect(history().filter((h) => /verif/.test(String(h.event)))).toHaveLength(0);
});

test('a secret in the checklist: BLOCKED CHECKLIST_SECRET_FOUND', async () => {
  const s = await deployed();
  const r = await verify(s.id, 'pass', filledChecklist(s.id, { 'version-identity': { evidence: 'password=Hunter2xyz' } }));
  expect(r).toMatchObject({ status: 'BLOCKED', reasons: ['CHECKLIST_SECRET_FOUND'] });
  expect(status(s.id)).toBe('DEPLOYED_PENDING_VERIFY');
});

test('Review Focus 2: the file edited after the request is REQUEST_STALE', async () => {
  const s = await deployed();
  const f = path.join(work, 'edit.json');
  fs.writeFileSync(f, JSON.stringify(filledChecklist(s.id)));
  const req = await sy('request', 'report-verify', '--run-id', s.id, '--result', 'pass', '--path', f);
  expect(req.status).toBe('NEED_USER');
  fs.writeFileSync(f, JSON.stringify(filledChecklist(s.id, { 'version-identity': { evidence: 'changed' } })));
  promptMock.mockReset();
  promptMock.mockResolvedValueOnce(req.fingerprint8 as string).mockResolvedValueOnce('Alice');
  expect(await sy('approve', req.code as string)).toMatchObject({ status: 'BLOCKED', reasons: ['REQUEST_STALE'] });
  expect(status(s.id)).toBe('DEPLOYED_PENDING_VERIFY');
});

test('from READY_FOR_DEPLOYMENT: STATE_NOT_REPORTABLE', async () => {
  const s = await atFinal({ home, work });
  const r = await verify(s.id, 'pass', filledChecklist(s.id));
  expect(r).toMatchObject({ status: 'BLOCKED', reasons: ['STATE_NOT_REPORTABLE'] });
  expect(status(s.id)).toBe('READY_FOR_DEPLOYMENT');
});

test('report-verify called directly is HUMAN_TTY_REQUIRED', async () => {
  const s = await deployed();
  const out = await runMain(['report-verify', '--run-id', s.id, '--result', 'fail']);
  expect(out.code).toBe(3);
  expect(json(out.stdout).reasons).toEqual(['HUMAN_TTY_REQUIRED']);
});

test('Ruling 12: VERIFIED + report-verify --result fail goes to RECOVERY_REQUIRED, phase 08 FAIL, verify-failed', async () => {
  const s = await deployed();
  expect((await verify(s.id, 'pass', filledChecklist(s.id))).status).toBe('DONE');
  expect(status(s.id)).toBe('VERIFIED');
  const r = await verify(s.id, 'fail');
  expect(r.status, JSON.stringify(r)).toBe('DONE');
  expect(status(s.id)).toBe('RECOVERY_REQUIRED');
  expect(readJ(path.join(s.dir, 'state.json')).phases['08_verify'].status).toBe('FAIL');
  expect(history().filter((h) => h.event === 'verify-failed')).toHaveLength(1);
  expect(readPending('demo', 'prod')?.verify_failed_at).toBeTruthy();
});

test('Ruling 12: VERIFIED + report-verify --result pass stays STATE_NOT_REPORTABLE', async () => {
  const s = await deployed();
  expect((await verify(s.id, 'pass', filledChecklist(s.id))).status).toBe('DONE');
  const r = await verify(s.id, 'pass', filledChecklist(s.id));
  expect(r).toMatchObject({ status: 'BLOCKED', reasons: ['STATE_NOT_REPORTABLE'] });
  expect(status(s.id)).toBe('VERIFIED');
});

test('Ruling 14: a FAIL checklist is saved as checklist-fail.json and its sha256 is in the history line', async () => {
  const s = await deployed();
  const body = filledChecklist(s.id, { 'site-available': { verdict: 'FAIL', evidence: 'error page' } });
  expect((await verify(s.id, 'pass', body)).status).toBe('DONE');
  const saved = path.join(s.dir, 'evidence', 'verify', 'checklist-fail.json');
  expect(readJ(saved)).toEqual(body);
  expect(history().filter((h) => h.event === 'verify-failed')).toMatchObject([{ checklist_sha256: sha256File(saved) }]);
});

test('Ruling 14 + 15: WAITING saves checklist-waiting-<n>.json, puts the sha256 in the event, approve is NEED_USER exit 2', async () => {
  const s = await deployed();
  addFollowUp(s.id);
  const f1 = path.join(work, 'w1.json');
  fs.writeFileSync(f1, JSON.stringify(filledChecklist(s.id, { 'next-day': { verdict: 'PENDING', evidence: '' } })));
  const req = await sy('request', 'report-verify', '--run-id', s.id, '--result', 'pass', '--path', f1);
  promptMock.mockReset();
  promptMock.mockResolvedValueOnce(req.fingerprint8 as string).mockResolvedValueOnce('Alice');
  const out = await runMain(['approve', req.code as string]);
  expect(out.code).toBe(2);
  expect(json(out.stdout)).toMatchObject({ status: 'NEED_USER', result: { state: 'WAITING_FOLLOW_UP', open_items: ['next-day'] } });
  const w1 = path.join(s.dir, 'evidence', 'verify', 'checklist-waiting-1.json');
  expect(sha256File(w1)).toBe(sha256File(f1));
  // a second waiting report gets its own file
  const f2 = path.join(work, 'w2.json');
  fs.writeFileSync(f2, JSON.stringify(filledChecklist(s.id, { 'next-day': { verdict: 'PENDING', evidence: '' }, 'site-available': { evidence: 'again' } })));
  const second = await formal(['report-verify', '--run-id', s.id, '--result', 'pass', '--path', f2]);
  expect(second.status).toBe('NEED_USER');
  expect(sha256File(path.join(s.dir, 'evidence', 'verify', 'checklist-waiting-2.json'))).toBe(sha256File(f2));
  const events = fs.readFileSync(path.join(s.dir, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const waiting = events.filter((e) => e.type === 'verify-waiting');
  expect(waiting).toHaveLength(2);
  expect(waiting[0].checklist_sha256).toBe(sha256File(f1));
});

test('Ruling 16: a FAIL item under an id not in the template counts as a failure', async () => {
  const s = await deployed();
  const body = filledChecklist(s.id);
  body.items.push({ id: 'extra-check', phase: 'immediate', how: 'x', verdict: 'FAIL', evidence: 'broken' });
  const r = await verify(s.id, 'pass', body);
  expect(r.status, JSON.stringify(r)).toBe('DONE');
  expect(status(s.id)).toBe('RECOVERY_REQUIRED');
  expect(history().filter((h) => h.event === 'verify-failed')).toMatchObject([{ failed: ['extra-check'] }]);
});

// ---- --prod-evidence ----
import { prodVerifyBinding } from '../../src/deploy/approval-binding.js';
import { sha256Text } from '../../src/core/hash.js';

/** Writes a confirmed production plan and an evidence file for session `p1` into a deployed run. */
function prodEvidenceFor(s: { id: string; dir: string }, hint: 'PASS' | 'FAIL' = 'PASS') {
  const pv = path.join(s.dir, 'prod-verify');
  fs.mkdirSync(pv, { recursive: true });
  fs.writeFileSync(path.join(pv, 'cases.json'), JSON.stringify({ cases: [] }));
  fs.writeFileSync(path.join(pv, 'steps.md'), 'steps');
  const plan = {
    run_id: s.id, url: 'https://app.example.test/', base: 'https://app.example.test/', origin: 'https://app.example.test',
    login_origins: [], cases_sha256: sha256File(path.join(pv, 'cases.json')), steps_sha256: sha256File(path.join(pv, 'steps.md')),
    manual: [], created_at: '2026-01-01T00:00:00Z',
  };
  fs.writeFileSync(path.join(pv, 'plan.json'), JSON.stringify(plan));
  const confirm = () => {
    const binding = prodVerifyBinding(loadRun(s.id), '24');
    fs.writeFileSync(path.join(pv, 'approval.json'), JSON.stringify({
      run_id: s.id, binding, valid_hours: 24, approved_by: 'A', approved_at: '2026-01-01T00:00:00Z', expires_at: '2020-01-02T00:00:00Z',
    }));
    return binding;
  };
  const binding = confirm();
  const ids = (readJ(templatePath(s.id)).items as { id: string }[]).map((i) => i.id);
  const evFile = path.join(s.dir, 'evidence', 'prod-verify', 'p1.json');
  fs.mkdirSync(path.dirname(evFile), { recursive: true });
  fs.writeFileSync(evFile, JSON.stringify({
    run_id: s.id, session: 'p1', approval_binding: binding, cases_sha256: plan.cases_sha256, result: 'PASS', cases: [],
    hints: ids.map((id) => ({ id, hint: id === 'version-identity' ? 'no_hint' : hint, why: 'x' })), blocked_navigations: 0, guard_down: false,
    created_at: '2026-01-01T00:00:00Z',
  }));
  return { evFile, pv, confirm, ids };
}
const verifyWithEvidence = async (id: string, result: string, body: unknown, session = 'p1') => {
  const f = path.join(work, `filled-${n++}.json`);
  fs.writeFileSync(f, JSON.stringify(body));
  return formal(['report-verify', '--run-id', id, '--result', result, '--path', f, '--prod-evidence', session]);
};

test('--prod-evidence: verified-checks cites manual+machine and the evidence hash', async () => {
  const s = await deployed();
  const e = prodEvidenceFor(s);
  const r = await verifyWithEvidence(s.id, 'pass', filledChecklist(s.id));
  expect(r.status, JSON.stringify(r)).toBe('DONE');
  expect(status(s.id)).toBe('VERIFIED');
  expect(history().filter((h) => h.event === 'verified-checks')).toMatchObject([
    { run_id: s.id, evidence_source: 'manual+machine', prod_evidence_sha256: sha256File(e.evFile) },
  ]);
});

test('--prod-evidence: the binding without the flag is unchanged and with the flag differs', async () => {
  const s = await deployed();
  const f = path.join(work, 'b.json');
  fs.writeFileSync(f, JSON.stringify(filledChecklist(s.id)));
  const { reportVerifyBinding } = await import('../../src/deploy/approval-binding.js');
  const run = loadRun(s.id);
  expect(reportVerifyBinding(run, 'pass', f)).toBe(sha256Text(`report-verify|${s.id}|${run.state.status}|pass|${sha256File(f)}`));
  const e = prodEvidenceFor(s);
  expect(reportVerifyBinding(run, 'pass', f, 'p1')).toBe(
    sha256Text(`report-verify|${s.id}|${run.state.status}|pass|${sha256File(f)}|prod-evidence|p1|${sha256File(e.evFile)}`),
  );
});

test('--prod-evidence: a re-confirmed plan makes the old evidence PROD_EVIDENCE_MISMATCH and writes nothing', async () => {
  const s = await deployed();
  const e = prodEvidenceFor(s);
  fs.writeFileSync(path.join(e.pv, 'steps.md'), 'steps changed by a new prod-verify run');
  e.confirm();
  const pendingBefore = fs.readFileSync(path.join(deploymentsDir(), 'demo', 'prod', 'pending.json'), 'utf8');
  const histBefore = JSON.stringify(history());
  const r = await verifyWithEvidence(s.id, 'pass', filledChecklist(s.id));
  expect(r.status).toBe('BLOCKED');
  expect(JSON.stringify(r)).toContain('PROD_EVIDENCE_MISMATCH');
  expect(JSON.stringify(history())).toBe(histBefore);
  expect(fs.readFileSync(path.join(deploymentsDir(), 'demo', 'prod', 'pending.json'), 'utf8')).toBe(pendingBefore);
  expect(status(s.id)).toBe('DEPLOYED_PENDING_VERIFY');
});

test('--prod-evidence: evidence of another run or a missing file is PROD_EVIDENCE_MISMATCH', async () => {
  const s = await deployed();
  const e = prodEvidenceFor(s);
  const ev = readJ(e.evFile);
  fs.writeFileSync(e.evFile, JSON.stringify({ ...ev, run_id: 'other-run' }));
  const a = await verifyWithEvidence(s.id, 'pass', filledChecklist(s.id));
  expect(JSON.stringify(a)).toContain('PROD_EVIDENCE_MISMATCH');
  fs.rmSync(e.evFile);
  const b = await verifyWithEvidence(s.id, 'pass', filledChecklist(s.id));
  expect(JSON.stringify(b)).toContain('PROD_EVIDENCE_MISMATCH');
  expect(history().filter((h) => h.event === 'verified-checks')).toHaveLength(0);
});

test('--prod-evidence: hints never override the person: PASS hints, FAIL checklist is RECOVERY_REQUIRED', async () => {
  const s = await deployed();
  const e = prodEvidenceFor(s, 'PASS');
  const id = e.ids.find((i) => /-smoke$/.test(i)) ?? 'site-available';
  const r = await verifyWithEvidence(s.id, 'pass', filledChecklist(s.id, { [id]: { verdict: 'FAIL', evidence: 'broken' } }));
  expect(r.status, JSON.stringify(r)).toBe('DONE');
  expect(status(s.id)).toBe('RECOVERY_REQUIRED');
  expect(r.result).toMatchObject({ failed: [id] });
  expect(history().filter((h) => h.event === 'verify-failed')).toMatchObject([
    { evidence_source: 'manual+machine', prod_evidence_sha256: sha256File(e.evFile) },
  ]);
});

test('--prod-evidence: editing the evidence between request and approve is REQUEST_STALE', async () => {
  const s = await deployed();
  const e = prodEvidenceFor(s);
  const f = path.join(work, 'stale.json');
  fs.writeFileSync(f, JSON.stringify(filledChecklist(s.id)));
  const req = await sy('request', 'report-verify', '--run-id', s.id, '--result', 'pass', '--path', f, '--prod-evidence', 'p1');
  expect(req.status, JSON.stringify(req)).toBe('NEED_USER');
  fs.writeFileSync(e.evFile, JSON.stringify({ ...readJ(e.evFile), blocked_navigations: 1 }));
  promptMock.mockReset();
  promptMock.mockResolvedValueOnce(req.fingerprint8 as string).mockResolvedValueOnce('Alice');
  const r = await sy('approve', req.code as string);
  expect(JSON.stringify(r)).toContain('REQUEST_STALE');
});

test('--prod-evidence is refused on other decisions', async () => {
  const s = await deployed();
  const r = await sy('request', 'report-deploy', '--run-id', s.id, '--result', 'success', '--prod-evidence', 'p1');
  expect(r.status).not.toBe('NEED_USER');
});

test('A1: --note is stored on verified-checks', async () => {
  const s = await deployed();
  const f = path.join(work, 'note-pass.json');
  fs.writeFileSync(f, JSON.stringify(filledChecklist(s.id)));
  const r = await formal(['report-verify', '--run-id', s.id, '--result', 'pass', '--path', f, '--note', 'checked by phone']);
  expect(r.status, JSON.stringify(r)).toBe('DONE');
  expect(history().find((h) => h.event === 'verified-checks')).toMatchObject({ note: 'checked by phone' });
});

test('A1: --note is stored on verify-failed', async () => {
  const s = await deployed();
  const r = await formal(['report-verify', '--run-id', s.id, '--result', 'fail', '--note', 'login broken']);
  expect(r.status, JSON.stringify(r)).toBe('DONE');
  expect(history().find((h) => h.event === 'verify-failed')).toMatchObject({ note: 'login broken' });
});

test('A1: a pass report without --note stores an empty note', async () => {
  const s = await deployed();
  const r = await verify(s.id, 'pass', filledChecklist(s.id));
  expect(r.status, JSON.stringify(r)).toBe('DONE');
  expect(history().find((h) => h.event === 'verified-checks')).toMatchObject({ note: '' });
});

test('A1: a note over 500 characters is refused at request time', async () => {
  const s = await deployed();
  const req = await sy('request', 'report-verify', '--run-id', s.id, '--result', 'fail', '--note', 'x'.repeat(501));
  expect(JSON.stringify(req)).toContain('INVALID_ARGUMENT');
  expect(history().filter((h) => h.event === 'verify-failed')).toHaveLength(0);
});

test('a note with a control character is refused at request time', async () => {
  const s = await deployed();
  const req = await sy('request', 'report-verify', '--run-id', s.id, '--result', 'fail', '--note', 'ok\u0007');
  expect(JSON.stringify(req)).toContain('INVALID_ARGUMENT');
  expect(history().filter((h) => h.event === 'verify-failed')).toHaveLength(0);
});

test('B4: from VERIFIED, --prod-evidence answers STATE_NOT_PROD_VERIFIABLE, not PROD_EVIDENCE_MISMATCH', async () => {
  const s = await deployed();
  prodEvidenceFor(s);
  expect((await verify(s.id, 'pass', filledChecklist(s.id))).status).toBe('DONE');
  expect(status(s.id)).toBe('VERIFIED');
  const r = await verifyWithEvidence(s.id, 'fail', filledChecklist(s.id));
  expect(r.status).toBe('BLOCKED');
  expect(r.reasons).toHaveLength(1);
  expect((r.reasons as string[])[0]).toMatch(/^STATE_NOT_PROD_VERIFIABLE:/);
  expect(JSON.stringify(r)).not.toContain('PROD_EVIDENCE_MISMATCH');
  expect(status(s.id)).toBe('VERIFIED');
});
