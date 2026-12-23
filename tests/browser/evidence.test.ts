import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { runMain } from '../../src/cli.js';
import { sha256File } from '../../src/core/hash.js';
import { browserRun, fakeResults, TARGET_SHA } from '../helpers/browser.js';
import { json, tmp } from '../helpers/project.js';

let home: string;
let work: string;
const saved = process.env.SHIPYARD_HOME;

beforeEach(() => {
  home = tmp('shipyard-bev-home-');
  work = tmp('shipyard-bev-work-');
  process.env.SHIPYARD_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});

const sy = async (...args: string[]) => json((await runMain(args)).stdout);
const readJ = (p: string) => JSON.parse(fs.readFileSync(p, 'utf8'));
const visible = (id: string, s: string) => sy('confirm-visible', '--run-id', id, '--session', s, '--approved-by', 'viewer');
const evidence = (id: string, s: string, ...more: string[]) => sy('browser-evidence', '--run-id', id, '--session', s, ...more);

test('T06p4 browser-evidence without a confirmed plan is BLOCKED and writes nothing', async () => {
  const { id, dir } = await browserRun(home, work, ['C1', 'C2'], false);
  fakeResults(dir, 's1', { headed: true, caseIds: ['C1', 'C2'] });
  await visible(id, 's1');
  const r = await evidence(id, 's1');
  expect(r.status).toBe('BLOCKED');
  expect(r.reasons.join('\n')).toContain('TEST_PLAN_NOT_CONFIRMED');
  expect(r.packets).toEqual([]);
  expect(fs.existsSync(path.join(dir, 'evidence', 'external-evidence-manifest.json'))).toBe(false);
});

test('missing results.json is ERROR BROWSER_RESULTS_MISSING', async () => {
  const { id } = await browserRun(home, work, ['C1']);
  const r = await evidence(id, 'nope');
  expect(r.status).toBe('ERROR');
  expect(r.code).toBe('BROWSER_RESULTS_MISSING');
});

test('T06c packets per PR, and T06d manifest entry fields', async () => {
  const { id, dir } = await browserRun(home, work, ['C1', 'C2']);
  fakeResults(dir, 's1', { headed: true, caseIds: ['C1', 'C2'] });
  expect((await visible(id, 's1')).status).toBe('DONE');
  const r = await evidence(id, 's1');
  expect(r.status).toBe('PASS');
  expect(r.packets).toEqual([
    { pr: 'PR101', status: 'PASS', id: 'pw-smoke-PR101-s1' },
    { pr: 'PR102', status: 'PASS', id: 'pw-smoke-PR102-s1' },
  ]);
  const packet = readJ(path.join(dir, 'evidence', 'browser', 's1', 'smoke-PR101.json'));
  expect(packet).toMatchObject({ status: 'PASS', tier: '1-2-browser', environment: 'local' });
  expect(packet.items[0]).toMatchObject({ pr: 'PR101', item: 'item C1', role: 'clerk', path: '/list', verdict: 'PASS' });
  const man = readJ(path.join(dir, 'evidence', 'external-evidence-manifest.json'));
  expect(man.schema_version).toBe('1.0');
  expect(man.head).toBe(TARGET_SHA);
  expect(man.evidence).toHaveLength(2);
  const e = man.evidence[0];
  expect(e).toMatchObject({
    id: 'pw-smoke-PR101-s1',
    type: 'manual',
    format: 'generic-json',
    path: 'browser/s1/smoke-PR101.json',
    required: true,
    prs: ['PR101'],
    tool: 'Playwright 1.0.0-test headed (chromium 1.0) via Shipyard',
    commit: TARGET_SHA,
    maxAgeHours: 72,
  });
  expect(e.sha256).toBe(sha256File(path.join(dir, 'evidence', 'browser', 's1', 'smoke-PR101.json')).toUpperCase());
  const side = readJ(path.join(dir, 'evidence', 'browser', 's1', 'smoke-PR101.shipyard.json'));
  expect(side).toMatchObject({ run_id: id, session: 's1', pr: 'PR101', target_sha: TARGET_SHA, headed: true, cases: 1, failed: 0, evidence_sha256: e.sha256 });
  expect(side.visible_confirmation).toMatchObject({ method: 'person-confirmed', by: 'viewer' });
  expect(side.results_sha256).toBe(sha256File(path.join(dir, 'browser', 's1', 'results.json')));
});

test('a session that was not headed, or has no confirm-visible, is BLOCKED but still registered', async () => {
  const { id, dir } = await browserRun(home, work, ['C1']);
  fakeResults(dir, 's1', { headed: false, caseIds: ['C1'] });
  const r = await evidence(id, 's1');
  expect(r.status).toBe('BLOCKED');
  expect(r.reasons.join('\n')).toContain('session was not headed');
  expect(r.reasons.join('\n')).toContain('confirm-visible');
  expect(r.packets).toHaveLength(1);
  const side = readJ(path.join(dir, 'evidence', 'browser', 's1', 'smoke-PR101.shipyard.json'));
  expect(side.visible_confirmation).toBeNull();
  expect(readJ(path.join(dir, 'evidence', 'external-evidence-manifest.json')).evidence[0].tool).toContain('headless');
});

test('--package without a package hash is a soft reason; with one it is recorded', async () => {
  const { id, dir } = await browserRun(home, work, ['C1']);
  fakeResults(dir, 's1', { headed: true, caseIds: ['C1'] });
  await visible(id, 's1');
  const r = await evidence(id, 's1', '--package');
  expect(r.status).toBe('BLOCKED');
  expect(r.reasons.join('\n')).toContain('PACKAGE_SHA_MISSING');
  fakeResults(dir, 's2', { headed: true, caseIds: ['C1'], packageSha: 'b'.repeat(64) });
  await visible(id, 's2');
  expect((await evidence(id, 's2', '--package')).status).toBe('PASS');
  expect(readJ(path.join(dir, 'evidence', 'browser', 's2', 'smoke-PR101.shipyard.json'))).toMatchObject({ target: 'package', package_sha256: 'b'.repeat(64) });
});

test('T06p8 cases not run and cases not in the plan are refused and the manifest is unchanged', async () => {
  const { id, dir } = await browserRun(home, work, ['C1', 'C2']);
  fakeResults(dir, 's1', { headed: true, caseIds: ['C1', 'C2'] });
  await visible(id, 's1');
  expect((await evidence(id, 's1')).status).toBe('PASS');
  const manPath = path.join(dir, 'evidence', 'external-evidence-manifest.json');
  const before = fs.readFileSync(manPath, 'utf8');

  fakeResults(dir, 's2', { headed: true, caseIds: ['C1'] });
  await visible(id, 's2');
  const a = await evidence(id, 's2');
  expect(a.status).toBe('BLOCKED');
  expect(a.reasons.join('\n')).toContain('PLAN_CASES_NOT_RUN: C2');
  expect(a.packets).toEqual([]);

  fakeResults(dir, 's3', { headed: true, caseIds: ['C1', 'C2', 'C3'] });
  await visible(id, 's3');
  const b = await evidence(id, 's3');
  expect(b.reasons.join('\n')).toContain('CASES_NOT_IN_PLAN: C3');
  expect(fs.readFileSync(manPath, 'utf8')).toBe(before);
  expect(fs.existsSync(path.join(dir, 'evidence', 'browser', 's2'))).toBe(false);
});

test('T06m a newer failing session supersedes an older pass; T06n a clean one supersedes it again, failure kept as history', async () => {
  const { id, dir } = await browserRun(home, work, ['C1', 'C2']);
  const sha = 'c'.repeat(64);
  const run = async (s: string, failed: number, packageSha = sha) => {
    fakeResults(dir, s, { headed: true, failed, caseIds: ['C1', 'C2'], packageSha });
    await visible(id, s);
    return evidence(id, s);
  };
  expect((await run('s1', 0)).superseded).toEqual([]);
  const r2 = await run('s2', 1);
  expect(r2.status).toBe('PASS');
  expect(r2.packets[0]).toEqual({ pr: 'PR101', status: 'FAIL', id: 'pw-smoke-PR101-s2' });
  expect(r2.superseded).toEqual(['pw-smoke-PR101-s1', 'pw-smoke-PR102-s1']);
  const manPath = path.join(dir, 'evidence', 'external-evidence-manifest.json');
  expect(readJ(manPath).evidence.map((e: { id: string }) => e.id).sort()).toEqual(['pw-smoke-PR101-s2', 'pw-smoke-PR102-s2']);

  const r3 = await run('s3', 0);
  expect(r3.superseded).toContain('pw-smoke-PR101-s2');
  const ledger = fs.readFileSync(path.join(dir, 'evidence', 'browser', 'superseded.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const row = ledger.find((l) => l.superseded === 'pw-smoke-PR101-s2');
  expect(row).toMatchObject({ pr: 'PR101', by: 'pw-smoke-PR101-s3', failed_in_superseded: 1 });
  expect(fs.existsSync(path.join(dir, 'evidence', 'browser', 's2', 'smoke-PR101.shipyard.json'))).toBe(true);
  expect(readJ(manPath).evidence.map((e: { id: string }) => e.id).sort()).toEqual(['pw-smoke-PR101-s3', 'pw-smoke-PR102-s3']);
});

test('a session for a different package does not supersede', async () => {
  const { id, dir } = await browserRun(home, work, ['C1']);
  for (const [s, sha] of [['s1', 'd'.repeat(64)], ['s2', 'e'.repeat(64)]] as const) {
    fakeResults(dir, s, { headed: true, caseIds: ['C1'], packageSha: sha });
    await visible(id, s);
    expect((await evidence(id, s)).superseded).toEqual([]);
  }
  expect(readJ(path.join(dir, 'evidence', 'external-evidence-manifest.json')).evidence).toHaveLength(2);
});

test('confirm-visible needs --approved-by and a safe session token, and records the statement', async () => {
  const { id, dir } = await browserRun(home, work, ['C1']);
  expect((await sy('confirm-visible', '--run-id', id, '--session', 's1')).code).toBe('INVALID_ARGUMENT');
  expect((await sy('confirm-visible', '--run-id', id, '--session', '../x', '--approved-by', 'viewer')).code).toBe('INVALID_ARGUMENT');
  expect((await visible(id, 's1')).status).toBe('DONE');
  expect(readJ(path.join(dir, 'approvals', 'visible-s1.json'))).toMatchObject({ run_id: id, session: 's1', approved_by: 'viewer' });
});
