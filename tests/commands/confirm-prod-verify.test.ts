import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { runMain } from '../../src/cli.js';
import { loadRun } from '../../src/core/run.js';
import { sha256File } from '../../src/core/hash.js';
import * as tty from '../../src/core/tty.js';
import { prodVerifyBinding } from '../../src/deploy/approval-binding.js';
import { checkProdApproval } from '../../src/prodverify/approval.js';
import { json, tmp } from '../helpers/project.js';
import { prodRun } from '../helpers/prodverify.js';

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
  home = tmp('shipyard-cpv-home-');
  work = tmp('shipyard-cpv-work-');
  process.env.SHIPYARD_HOME = home;
  vi.mocked(tty.isInteractive).mockReturnValue(true);
});
afterEach(() => {
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const sy = async (...args: string[]) => json((await runMain(args)).stdout);
const URL_OK = 'https://app.example.test/site/';
const CFG = { prod_verify: { page_extensions: ['.aspx'], web_root: 'web' } };
const FILES = { 'web/Orders/List.aspx': 'x' };
const ROW = [['clerk', 'List.aspx', 'open', 'rows shown', 'no']];
const pv = (dir: string, f: string) => path.join(dir, 'prod-verify', f);

async function planned() {
  const s = await prodRun(home, work, { files: FILES, config: CFG, prs: { PR101: { rows: ROW } } });
  const r = await sy('prod-verify', '--run-id', s.id, '--url', URL_OK);
  expect(r.status, JSON.stringify(r)).toBe('NEED_USER');
  return s;
}
async function request(id: string, ...extra: string[]) {
  return sy('request', 'confirm-prod-verify', '--run-id', id, ...extra);
}
async function approveReq(req: Record<string, unknown>) {
  promptMock.mockReset();
  promptMock.mockResolvedValueOnce(req.fingerprint8 as string).mockResolvedValueOnce('Alice');
  return sy('approve', req.code as string);
}
async function confirmed() {
  const s = await planned();
  const req = await request(s.id);
  expect(req.status, JSON.stringify(req)).toBe('NEED_USER');
  const r = await approveReq(req);
  expect(r.status, JSON.stringify(r)).toBe('DONE');
  return { s, r };
}
const openProd = (id: string, ...extra: string[]) =>
  sy('browser', 'open', '--run-id', id, '--session', 'p1', '--url', URL_OK, '--mode', 'prod-readonly', ...extra);

test('calling confirm-prod-verify directly needs a human terminal', async () => {
  const s = await planned();
  vi.mocked(tty.isInteractive).mockReturnValue(false);
  const r = await sy('confirm-prod-verify', '--run-id', s.id);
  expect(r).toMatchObject({ status: 'BLOCKED', reasons: ['HUMAN_TTY_REQUIRED'] });
});

test('request then approve writes approval.json valid 24 h and lists the next commands', async () => {
  const { s, r } = await confirmed();
  const a = JSON.parse(fs.readFileSync(pv(s.dir, 'approval.json'), 'utf8'));
  expect(a).toMatchObject({ run_id: s.id, valid_hours: 24, approved_by: 'Alice' });
  expect(Date.parse(a.expires_at) - Date.parse(a.approved_at)).toBe(24 * 3600 * 1000);
  expect(a.binding).toBe(prodVerifyBinding(loadRun(s.id), undefined));
  const text = JSON.stringify(r);
  expect(text).toContain('--mode prod-readonly');
  expect(text).toContain('prod-evidence');
  expect(text).toContain('--session p1');
  const events = fs.readFileSync(path.join(s.dir, 'events.jsonl'), 'utf8');
  expect(events).toContain('prod-verify-confirmed');
  expect(checkProdApproval(loadRun(s.id), { url: URL_OK, requireUnexpired: true }).ok).toBe(true);
});

test('--valid-hours outside 1-72 is INVALID_ARGUMENT', async () => {
  const s = await planned();
  const r = await request(s.id, '--valid-hours', '73');
  expect(r.status).toBe('ERROR');
  expect(r.code).toBe('INVALID_ARGUMENT');
});

test('request without a plan is PROD_PLAN_MISSING', async () => {
  const s = await prodRun(home, work, { files: FILES, config: CFG, prs: { PR101: { rows: ROW } } });
  const r = await request(s.id);
  expect(r.code).toBe('PROD_PLAN_MISSING');
});

test('prod-verify re-run between request and approve is REQUEST_STALE', async () => {
  const s = await planned();
  const req = await request(s.id);
  fs.appendFileSync(pv(s.dir, 'steps.md'), '\nedited\n');
  const r = await approveReq(req);
  expect(r.status).toBe('BLOCKED');
  expect(JSON.stringify(r)).toContain('REQUEST_STALE');
  expect(fs.existsSync(pv(s.dir, 'approval.json'))).toBe(false);
});

test('opening before any confirmation is PROD_NOT_CONFIRMED and creates no session', async () => {
  const s = await planned();
  const r = await openProd(s.id);
  expect(r.status).toBe('BLOCKED');
  expect(r.reasons.join('\n')).toContain('PROD_NOT_CONFIRMED');
  expect(fs.existsSync(path.join(s.dir, 'browser', 'p1'))).toBe(false);
});

test('cases.json edited after approve is PROD_CONFIRM_STALE and creates no session', async () => {
  const { s } = await confirmed();
  fs.appendFileSync(pv(s.dir, 'cases.json'), '\n');
  const r = await openProd(s.id);
  expect(r.status).toBe('BLOCKED');
  expect(r.reasons.join('\n')).toContain('PROD_CONFIRM_STALE');
  expect(fs.existsSync(path.join(s.dir, 'browser', 'p1'))).toBe(false);
});

test('an expired approval is PROD_CONFIRM_EXPIRED', async () => {
  const { s } = await confirmed();
  const f = pv(s.dir, 'approval.json');
  const a = JSON.parse(fs.readFileSync(f, 'utf8'));
  fs.writeFileSync(f, JSON.stringify({ ...a, expires_at: '2020-01-01T00:00:00Z' }));
  const r = await openProd(s.id);
  expect(r.reasons.join('\n')).toContain('PROD_CONFIRM_EXPIRED');
  expect(checkProdApproval(loadRun(s.id), { requireUnexpired: false }).ok).toBe(true);
});

test('a --url that differs by a path is PROD_URL_MISMATCH', async () => {
  const { s } = await confirmed();
  const r = await sy('browser', 'open', '--run-id', s.id, '--session', 'p1', '--url', URL_OK + 'extra', '--mode', 'prod-readonly');
  expect(r.reasons.join('\n')).toContain('PROD_URL_MISMATCH');
  expect(fs.existsSync(path.join(s.dir, 'browser', 'p1'))).toBe(false);
});

test('--allow other than the plan origin is URL_NOT_ALLOWED', async () => {
  const { s } = await confirmed();
  const r = await openProd(s.id, '--allow', 'https://other.example.test');
  expect(r.status).toBe('BLOCKED');
  expect(r.reasons.join('\n')).toContain('URL_NOT_ALLOWED');
  expect(fs.existsSync(path.join(s.dir, 'browser', 'p1'))).toBe(false);
});

test('a run moved to VERIFIED is STATE_NOT_PROD_VERIFIABLE', async () => {
  const { s } = await confirmed();
  const sf = path.join(s.dir, 'state.json');
  fs.writeFileSync(sf, JSON.stringify({ ...JSON.parse(fs.readFileSync(sf, 'utf8')), status: 'VERIFIED' }));
  const r = await openProd(s.id);
  expect(r.reasons.join('\n')).toContain('STATE_NOT_PROD_VERIFIABLE');
  expect(fs.existsSync(path.join(s.dir, 'browser', 'p1'))).toBe(false);
});

test('run-cases in a prod session accepts only the plan cases.json', async () => {
  const { s } = await confirmed();
  const dir = path.join(s.dir, 'browser', 'p1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify({ mode: 'prod-readonly' }));
  const other = path.join(work, 'cases.json');
  fs.writeFileSync(other, JSON.stringify({ cases: [] }));
  const r = await sy('browser', 'run-cases', '--run-id', s.id, '--session', 'p1', '--cases', other);
  expect(r.status).toBe('BLOCKED');
  expect(r.reasons.join('\n')).toContain('PROD_CASES_PATH');
});

test('with a valid confirmation the open check passes and the next rule (headed window) answers', async () => {
  const { s } = await confirmed();
  const r = await openProd(s.id, '--headless');
  expect(r.status).toBe('BLOCKED');
  expect(r.reasons).toEqual(['PROD_HEADED_REQUIRED']);
});

test('plan.origin is not trusted: a hand-edited origin does not widen what open allows', async () => {
  const { s } = await confirmed();
  const f = pv(s.dir, 'plan.json');
  const plan = JSON.parse(fs.readFileSync(f, 'utf8'));
  fs.writeFileSync(f, JSON.stringify({ ...plan, origin: 'https://other.example.test', base: 'https://other.example.test/' }, null, 2));
  const bad = await openProd(s.id, '--allow', 'https://other.example.test');
  expect(bad.reasons.join(String.fromCharCode(10))).toContain('URL_NOT_ALLOWED');
  const good = await openProd(s.id, '--allow', 'https://app.example.test', '--headless');
  expect(good.reasons).toEqual(['PROD_HEADED_REQUIRED']);
});

test('run-cases after cases.json was edited is PROD_CONFIRM_STALE; a missing session is SESSION_MISSING', async () => {
  const { s } = await confirmed();
  const none = await sy('browser', 'run-cases', '--run-id', s.id, '--session', 'p1', '--cases', pv(s.dir, 'cases.json'));
  expect(none.reasons).toEqual(['SESSION_MISSING: No open browser session with this name. Run browser open first.']);
  const dir = path.join(s.dir, 'browser', 'p1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify({ mode: 'prod-readonly' }));
  fs.appendFileSync(pv(s.dir, 'cases.json'), String.fromCharCode(10));
  const r = await sy('browser', 'run-cases', '--run-id', s.id, '--session', 'p1', '--cases', pv(s.dir, 'cases.json'));
  expect(r.status).toBe('BLOCKED');
  expect(r.reasons.join(String.fromCharCode(10))).toContain('PROD_CONFIRM_STALE');
});

test('I1: run-cases in a session opened under confirmation A1 is PROD_CONFIRM_STALE after a re-plan and a new confirmation A2', async () => {
  const { s } = await confirmed();
  const a1 = JSON.parse(fs.readFileSync(pv(s.dir, 'approval.json'), 'utf8')) as { binding: string };
  const plan1 = JSON.parse(fs.readFileSync(pv(s.dir, 'plan.json'), 'utf8')) as { cases_sha256: string };
  const dir = path.join(s.dir, 'browser', 'p1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify({ mode: 'prod-readonly', approval_binding: a1.binding, cases_sha256: plan1.cases_sha256 }));
  // the session matches the current confirmation: the check passes and the next step (a browser that is not there) answers
  const same = await sy('browser', 'run-cases', '--run-id', s.id, '--session', 'p1', '--cases', pv(s.dir, 'cases.json'));
  expect(JSON.stringify(same)).not.toContain('PROD_CONFIRM_STALE');
  // re-plan: another page behind the same case id, then a new confirmation
  const f = pv(s.dir, 'cases.json');
  const doc = JSON.parse(fs.readFileSync(f, 'utf8')) as { cases: { steps: { url?: string }[] }[] };
  doc.cases[0]!.steps[0]!.url = 'Orders/Edit.aspx';
  fs.writeFileSync(f, JSON.stringify(doc));
  const planFile = pv(s.dir, 'plan.json');
  fs.writeFileSync(planFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(planFile, 'utf8')), cases_sha256: sha256File(f) }));
  fs.writeFileSync(pv(s.dir, 'approval.json'), JSON.stringify({ ...a1, binding: prodVerifyBinding(loadRun(s.id), '24') }));
  const r = await sy('browser', 'run-cases', '--run-id', s.id, '--session', 'p1', '--cases', f);
  expect(r.status).toBe('BLOCKED');
  expect(r.reasons.join(String.fromCharCode(10))).toContain('PROD_CONFIRM_STALE');
});
