import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { runMain } from '../../src/cli.js';
import { sha256File } from '../../src/core/hash.js';
import { json, tmp } from '../helpers/project.js';
import { prodRun } from '../helpers/prodverify.js';

let home: string;
let work: string;
const saved = process.env.SHIPYARD_HOME;
beforeEach(() => {
  home = tmp('shipyard-pvc-home-');
  work = tmp('shipyard-pvc-work-');
  process.env.SHIPYARD_HOME = home;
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
const FILES = { 'web/Orders/List.aspx': 'x', 'web/Orders/Edit.aspx': 'x' };
const ROW = [['clerk', 'List.aspx', 'open', 'rows shown', 'no']];
const pvDir = (dir: string) => path.join(dir, 'prod-verify');

test('config unset: every page is manual and nothing is planned', async () => {
  const s = await prodRun(home, work, { files: FILES, prs: { PR101: { rows: ROW } } });
  const r = await sy('prod-verify', '--run-id', s.id, '--url', URL_OK);
  expect(r.status).toBe('NEED_USER');
  expect(r.reasons).toEqual([expect.stringContaining('NO_READONLY_PAGES')]);
  expect(fs.readFileSync(path.join(pvDir(s.dir), 'steps.md'), 'utf8')).toContain('NO_PAGE_EXTENSIONS');
  expect(fs.existsSync(path.join(pvDir(s.dir), 'plan.json'))).toBe(false);
});

test('valid run writes the three files with matching hashes and drops an old approval', async () => {
  const s = await prodRun(home, work, { files: FILES, config: CFG, prs: { PR101: { rows: ROW } } });
  fs.mkdirSync(pvDir(s.dir), { recursive: true });
  fs.writeFileSync(path.join(pvDir(s.dir), 'approval.json'), '{}');
  const r = await sy('prod-verify', '--run-id', s.id, '--url', URL_OK, '--login-origin', 'https://sso.example.test');
  expect(r.status, JSON.stringify(r)).toBe('NEED_USER');
  expect(r.cases).toBe(1);
  expect(r.needs).toEqual([expect.stringContaining('confirm-prod-verify')]);
  const plan = JSON.parse(fs.readFileSync(path.join(pvDir(s.dir), 'plan.json'), 'utf8'));
  expect(plan.cases_sha256).toBe(sha256File(path.join(pvDir(s.dir), 'cases.json')));
  expect(plan.steps_sha256).toBe(sha256File(path.join(pvDir(s.dir), 'steps.md')));
  expect(plan.base).toBe(URL_OK);
  expect(plan.login_origins).toEqual(['https://sso.example.test']);
  expect(fs.existsSync(path.join(pvDir(s.dir), 'approval.json'))).toBe(false);
  const cases = JSON.parse(fs.readFileSync(path.join(pvDir(s.dir), 'cases.json'), 'utf8'));
  expect(cases.cases[0].steps[0]).toMatchObject({ action: 'goto', url: 'Orders/List.aspx' });
});

test('wrong state is blocked and creates nothing', async () => {
  const s = await prodRun(home, work, { files: FILES, config: CFG, prs: { PR101: { rows: ROW } }, status: 'PACKAGE_VERIFIED' });
  const r = await sy('prod-verify', '--run-id', s.id, '--url', URL_OK);
  expect(r.status).toBe('BLOCKED');
  expect(r.reasons).toEqual([expect.stringContaining('STATE_NOT_PROD_VERIFIABLE')]);
  expect(fs.existsSync(pvDir(s.dir))).toBe(false);
});

test('bad urls and login origins are blocked', async () => {
  const s = await prodRun(home, work, { files: FILES, config: CFG, prs: { PR101: { rows: ROW } } });
  const a = await sy('prod-verify', '--run-id', s.id, '--url', 'http://example.test/');
  expect([a.status, a.reasons]).toEqual(['BLOCKED', [expect.stringContaining('PROD_URL_NOT_HTTPS')]]);
  const b = await sy('prod-verify', '--run-id', s.id, '--url', URL_OK, '--login-origin', 'https://sso.example.test/path');
  expect([b.status, b.reasons]).toEqual(['BLOCKED', [expect.stringContaining('PROD_URL_INVALID')]]);
  expect(fs.existsSync(pvDir(s.dir))).toBe(false);
});

test('--path with a click and a bad goto is PROD_PLAN_INVALID and writes nothing', async () => {
  const s = await prodRun(home, work, { files: FILES, config: CFG, prs: { PR101: { rows: ROW } } });
  const f = path.join(work, 'cases.json');
  const steps = [{ action: 'goto', url: '/x' }, { action: 'click', selector: '#a' }, { action: 'expect-path', expect: 'x' }];
  fs.writeFileSync(f, JSON.stringify({ cases: [{ id: 'C1', pr: 'PR101', role: 'clerk', item: '', steps }] }));
  const r = await sy('prod-verify', '--run-id', s.id, '--url', URL_OK, '--path', f);
  expect(r.status).toBe('BLOCKED');
  const text = (r.reasons as string[]).join('\n');
  expect(text).toContain('PROD_PLAN_INVALID');
  expect(text).toContain('READ_ONLY');
  expect(text).toContain('PROD_GOTO_INVALID');
  expect(fs.existsSync(pvDir(s.dir))).toBe(false);
  expect((r.reasons as string[]).filter((x) => x.startsWith('PROD_PLAN_INVALID'))).toHaveLength(1);
});

test('a valid --path file is used as the cases', async () => {
  const s = await prodRun(home, work, { files: FILES, config: CFG, prs: { PR101: { rows: ROW } } });
  const f = path.join(work, 'cases.json');
  const steps = [{ action: 'goto', url: 'Orders/List.aspx' }, { action: 'expect-text', selector: 'h1', expect: 'Orders' }];
  fs.writeFileSync(f, JSON.stringify({ cases: [{ id: 'C1', pr: 'PR101', role: 'clerk', item: 'PR101-smoke', steps }] }));
  const r = await sy('prod-verify', '--run-id', s.id, '--url', URL_OK, '--path', f);
  expect(r.status, JSON.stringify(r)).toBe('NEED_USER');
  expect(JSON.parse(fs.readFileSync(path.join(pvDir(s.dir), 'cases.json'), 'utf8')).cases[0].id).toBe('C1');
});

// ---- prod-evidence ----
import { loadRun } from '../../src/core/run.js';
import { prodVerifyBinding } from '../../src/deploy/approval-binding.js';

async function closedProd(o: { mode?: string; headed?: boolean; open?: boolean; steps?: object[]; closed?: object } = {}) {
  const s = await prodRun(home, work, { files: FILES, config: CFG, prs: { PR101: { rows: ROW } } });
  await sy('prod-verify', '--run-id', s.id, '--url', URL_OK);
  const run = loadRun(s.id);
  const plan = JSON.parse(fs.readFileSync(path.join(pvDir(s.dir), 'plan.json'), 'utf8'));
  const cases = JSON.parse(fs.readFileSync(path.join(pvDir(s.dir), 'cases.json'), 'utf8')).cases as { id: string }[];
  fs.writeFileSync(
    path.join(pvDir(s.dir), 'approval.json'),
    JSON.stringify({ run_id: s.id, binding: prodVerifyBinding(run, undefined), valid_hours: 24, approved_by: 'A', approved_at: '2026-01-01T00:00:00Z', expires_at: '2020-01-02T00:00:00Z' }),
  );
  const dir = path.join(s.dir, 'browser', 'p1');
  fs.mkdirSync(dir, { recursive: true });
  const approval = JSON.parse(fs.readFileSync(path.join(pvDir(s.dir), 'approval.json'), 'utf8')) as { binding: string };
  const sess = { run_id: s.id, session: 'p1', mode: o.mode ?? 'prod-readonly', headed: o.headed ?? true, login_url_regex: '/login', base_url: plan.base, approval_binding: approval.binding, cases_sha256: plan.cases_sha256, blocked_navigations: 0, closed_at: '2026-01-01T00:00:00Z', ...(o.closed ?? {}) };
  fs.writeFileSync(path.join(dir, o.open ? 'session.json' : 'session.closed.json'), JSON.stringify(sess));
  const id = cases[0]!.id;
  const steps = o.steps ?? [
    { case: id, pr: 'PR101', item: 'open', action: 'goto', result: 'PASS', path: '/site/Orders/List.aspx', status: 200 },
    { case: id, pr: 'PR101', item: 'open', action: 'expect-path', result: 'PASS', path: '/site/Orders/List.aspx' },
  ];
  fs.writeFileSync(path.join(dir, 'steps.jsonl'), steps.map((x) => JSON.stringify(x)).join('\n') + '\n');
  return { s, id };
}
const ev = (id: string) => sy('prod-evidence', '--run-id', id, '--session', 'p1');

test('prod-evidence: open session is SESSION_NOT_CLOSED', async () => {
  const { s } = await closedProd({ open: true });
  const r = await ev(s.id);
  expect([r.status, r.reasons]).toEqual(['BLOCKED', [expect.stringContaining('SESSION_NOT_CLOSED')]]);
});

test('prod-evidence: test-mode session is NOT_PROD_SESSION', async () => {
  const { s } = await closedProd({ mode: 'test' });
  expect((await ev(s.id)).reasons).toEqual([expect.stringContaining('NOT_PROD_SESSION')]);
});

test('prod-evidence: headless session is PROD_HEADED_REQUIRED', async () => {
  const { s } = await closedProd({ headed: false });
  expect((await ev(s.id)).reasons).toEqual([expect.stringContaining('PROD_HEADED_REQUIRED')]);
});

test('prod-evidence: no approval is PROD_NOT_CONFIRMED', async () => {
  const { s } = await closedProd();
  fs.rmSync(path.join(pvDir(s.dir), 'approval.json'));
  expect((await ev(s.id)).reasons).toEqual([expect.stringContaining('PROD_NOT_CONFIRMED')]);
});

test('prod-evidence: valid closed session writes evidence and leaves state.json byte-identical (expired approval is accepted)', async () => {
  const { s } = await closedProd();
  const before = fs.readFileSync(path.join(s.dir, 'state.json'));
  const r = await ev(s.id);
  expect(r.status, JSON.stringify(r)).toBe('DONE');
  expect(r.result).toBe('PASS');
  expect(r.evidence_sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(fs.readFileSync(path.join(s.dir, 'state.json')).equals(before)).toBe(true);
  const file = path.join(s.dir, 'evidence', 'prod-verify', 'p1.json');
  expect(sha256File(file)).toBe(r.evidence_sha256);
  const e = JSON.parse(fs.readFileSync(file, 'utf8'));
  expect(e).toMatchObject({ run_id: s.id, session: 'p1', result: 'PASS', blocked_navigations: 0 });
  expect(fs.readFileSync(path.join(pvDir(s.dir), 'result-p1.md'), 'utf8')).toContain('PASS');
});

test('prod-evidence: a blocked navigation makes a passing run INCOMPLETE', async () => {
  const { s, id } = await closedProd();
  const f = path.join(s.dir, 'browser', 'p1', 'steps.jsonl');
  fs.appendFileSync(f, JSON.stringify({ at: 'x', result: 'BLOCKED', detail: 'PROD_NAVIGATION_BLOCKED', origin: 'https://evil.example.test' }) + '\n');
  void id;
  const r = await ev(s.id);
  expect([r.result, (JSON.parse(fs.readFileSync(path.join(s.dir, 'evidence', 'prod-verify', 'p1.json'), 'utf8'))).blocked_navigations]).toEqual(['INCOMPLETE', 1]);
});

test('prod-evidence: guard_down in session.closed.json makes a passing run INCOMPLETE', async () => {
  const { s } = await closedProd({ closed: { guard_down: true } });
  expect((await ev(s.id)).result).toBe('INCOMPLETE');
});

test('prod-evidence: a PROD_GUARD_DOWN line makes a passing run INCOMPLETE', async () => {
  const { s } = await closedProd();
  fs.appendFileSync(path.join(s.dir, 'browser', 'p1', 'steps.jsonl'), JSON.stringify({ at: 'x', result: 'BLOCKED', detail: 'PROD_GUARD_DOWN' }) + '\n');
  expect((await ev(s.id)).result).toBe('INCOMPLETE');
});

test('prod-evidence: a failed case is FAIL and version-identity stays no_hint', async () => {
  const { s, id } = await closedProd();
  fs.writeFileSync(path.join(s.dir, 'browser', 'p1', 'steps.jsonl'), JSON.stringify({ case: id, pr: 'PR101', action: 'goto', result: 'FAIL', detail: 'HTTP_STATUS 500', path: '/a', status: 500 }) + '\n');
  const r = await ev(s.id);
  expect(r.result).toBe('FAIL');
  expect((r.hints as { id: string; hint: string }[]).find((h) => h.id === 'version-identity')?.hint).toBe('no_hint');
});

test('prod-evidence: an empty cases.json is BLOCKED, never PASS', async () => {
  const { s } = await closedProd();
  const f = path.join(pvDir(s.dir), 'cases.json');
  fs.writeFileSync(f, JSON.stringify({ cases: [] }));
  const r = await ev(s.id);
  expect(r.status).toBe('BLOCKED');
  expect(fs.existsSync(path.join(s.dir, 'evidence', 'prod-verify', 'p1.json'))).toBe(false);
});

test('prod-evidence: a missing cases.json is BLOCKED', async () => {
  const { s } = await closedProd();
  fs.rmSync(path.join(pvDir(s.dir), 'cases.json'));
  expect((await ev(s.id)).status).toBe('BLOCKED');
});

// ---- final review fixes ----
const rewritePlanFiles = (dir: string, cases: object[]) => {
  const f = path.join(pvDir(dir), 'cases.json');
  fs.writeFileSync(f, JSON.stringify({ cases }));
  const planFile = path.join(pvDir(dir), 'plan.json');
  const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  fs.writeFileSync(planFile, JSON.stringify({ ...plan, cases_sha256: sha256File(f) }));
};
const reconfirm = (s: { id: string; dir: string }) => {
  fs.writeFileSync(
    path.join(pvDir(s.dir), 'approval.json'),
    JSON.stringify({ run_id: s.id, binding: prodVerifyBinding(loadRun(s.id), undefined), valid_hours: 24, approved_by: 'A', approved_at: '2026-01-01T00:00:00Z', expires_at: '2020-01-02T00:00:00Z' }),
  );
};

test('I1: a session that ran under confirmation A1 gives no evidence after the plan was changed and confirmed again (A2)', async () => {
  const { s, id } = await closedProd();
  const e1 = await ev(s.id);
  expect(e1.status, JSON.stringify(e1)).toBe('DONE');
  // re-plan: same case id, another page; confirm again
  rewritePlanFiles(s.dir, [{ id, pr: 'PR101', role: 'clerk', item: 'PR101-smoke', expected: '', steps: [{ action: 'goto', url: 'Orders/Edit.aspx' }, { action: 'expect-path', expect: 'Edit' }] }]);
  reconfirm(s);
  fs.rmSync(path.join(s.dir, 'evidence', 'prod-verify', 'p1.json'));
  const r = await ev(s.id);
  expect(r.status).toBe('BLOCKED');
  expect(JSON.stringify(r)).toContain('PROD_EVIDENCE_MISMATCH');
  expect(fs.existsSync(path.join(s.dir, 'evidence', 'prod-verify', 'p1.json'))).toBe(false);
});

test('I1: a session without the stored confirmation is PROD_EVIDENCE_MISMATCH', async () => {
  const { s } = await closedProd({ closed: { approval_binding: undefined, cases_sha256: undefined } });
  expect(JSON.stringify(await ev(s.id))).toContain('PROD_EVIDENCE_MISMATCH');
});

test('M1: a session name that is open again (session.json next to an old session.closed.json) gives no evidence', async () => {
  const { s } = await closedProd();
  fs.writeFileSync(path.join(s.dir, 'browser', 'p1', 'session.json'), JSON.stringify({ mode: 'prod-readonly' }));
  const r = await ev(s.id);
  expect([r.status, r.reasons]).toEqual(['BLOCKED', [expect.stringContaining('SESSION_NOT_CLOSED')]]);
});

test('M3: plan.json records the effective login regex; the default is used without config', async () => {
  const s = await prodRun(home, work, { files: FILES, config: CFG, prs: { PR101: { rows: ROW } } });
  await sy('prod-verify', '--run-id', s.id, '--url', URL_OK);
  expect(JSON.parse(fs.readFileSync(path.join(pvDir(s.dir), 'plan.json'), 'utf8')).login_regex).toBe('/(login|signin)\\b');
});

test('M3: plan.json takes the regex from the repo config smoke.login_url_regex', async () => {
  const t = await prodRun(home, work, { files: FILES, config: { ...CFG, smoke: { login_url_regex: '/sso\\b', allow_origins: [] } }, prs: { PR101: { rows: ROW } } });
  await sy('prod-verify', '--run-id', t.id, '--url', URL_OK);
  expect(JSON.parse(fs.readFileSync(path.join(pvDir(t.dir), 'plan.json'), 'utf8')).login_regex).toBe('/sso\\b');
});

test('M3: changing login_regex after the confirmation makes it PROD_CONFIRM_STALE', async () => {
  const { s } = await closedProd();
  const { checkProdApproval } = await import('../../src/prodverify/approval.js');
  expect(checkProdApproval(loadRun(s.id), { requireUnexpired: false }).ok).toBe(true);
  const planFile = path.join(pvDir(s.dir), 'plan.json');
  fs.writeFileSync(planFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(planFile, 'utf8')), login_regex: '.^' }));
  const r = checkProdApproval(loadRun(s.id), { requireUnexpired: false });
  expect(r.ok).toBe(false);
  expect(JSON.stringify(r)).toContain('PROD_CONFIRM_STALE');
});

test('M3: prod-evidence uses the plan login regex, not the one stored in the session', async () => {
  // the only goto went to a login path; the session claims a regex that would not match it
  const { s, id } = await closedProd({
    closed: { login_url_regex: 'zzz-never' },
    steps: [
      { case: id0(), pr: 'PR101', item: 'open', action: 'goto', result: 'PASS', path: '/site/login', status: 200 },
      { case: id0(), pr: 'PR101', item: 'open', action: 'expect-path', result: 'PASS', path: '/site/login' },
    ],
  });
  void id;
  const r = await ev(s.id);
  expect((r.hints as { id: string; hint: string }[]).find((h) => h.id === 'site-available')?.hint).toBe('no_hint');
});
function id0(): string {
  return 'PV101-1';
}
