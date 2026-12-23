import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { loadRun } from '../../src/core/run.js';
import { REQUIRED_POSITIVE, checkChecklist } from '../../src/deploy/checklist.js';
import { atFinal, filledChecklist, templatePath } from '../helpers/after-deploy.js';
import { tmp } from '../helpers/project.js';

let home: string;
let work: string;
const saved = process.env.SHIPYARD_HOME;
beforeEach(() => {
  home = tmp('shipyard-cl-home-');
  work = tmp('shipyard-cl-work-');
  process.env.SHIPYARD_HOME = home;
});
afterEach(() => {
  delete process.env.TEST_TGZ;
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

async function setup() {
  const s = await atFinal({ home, work });
  const run = loadRun(s.id);
  const file = path.join(work, 'filled.json');
  const check = (body: unknown, allPass = false) => {
    fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
    return checkChecklist(run, file, { allPass });
  };
  const tpl = JSON.parse(fs.readFileSync(templatePath(s.id), 'utf8'));
  return { s, check, tpl };
}

test('REQUIRED_POSITIVE', () => {
  expect(REQUIRED_POSITIVE).toEqual(['version-identity', 'site-available']);
});

test('all PASS is ok and carries the file sha256', async () => {
  const { s, check } = await setup();
  const r = check(filledChecklist(s.id));
  expect(r).toMatchObject({ ok: true, reasons: [], failed: [], pendingNow: [], pendingLater: [] });
  expect(r.sha256).toMatch(/^[0-9a-f]{64}$/);
});

test('another run_id, bad JSON and a bad verdict are CHECKLIST_INVALID', async () => {
  const { s, check } = await setup();
  expect(check({ ...filledChecklist(s.id), run_id: 'other' }).reasons).toEqual(['CHECKLIST_INVALID']);
  expect(check('{not json').reasons).toEqual(['CHECKLIST_INVALID']);
  expect(check(filledChecklist(s.id, { 'version-identity': { verdict: 'MAYBE' } })).reasons).toContain('CHECKLIST_INVALID');
});

test('a template item missing is CHECKLIST_INCOMPLETE', async () => {
  const { s, check } = await setup();
  expect(check(filledChecklist(s.id, {}, ['site-available'])).reasons).toEqual(['CHECKLIST_INCOMPLETE']);
});

test('PASS without evidence is EVIDENCE_MISSING', async () => {
  const { s, check } = await setup();
  expect(check(filledChecklist(s.id, { 'version-identity': { evidence: '  ' } })).reasons).toEqual(['EVIDENCE_MISSING']);
});

test('NOT_APPLICABLE on a required check, or without reason, is NOT_APPLICABLE_REFUSED', async () => {
  const { s, check, tpl } = await setup();
  expect(check(filledChecklist(s.id, { 'site-available': { verdict: 'NOT_APPLICABLE', reason: 'no site' } })).reasons).toEqual(['NOT_APPLICABLE_REFUSED']);
  const other = (tpl.items as { id: string }[]).find((i) => !REQUIRED_POSITIVE.includes(i.id))!.id;
  expect(check(filledChecklist(s.id, { [other]: { verdict: 'NOT_APPLICABLE' } })).reasons).toEqual(['NOT_APPLICABLE_REFUSED']);
  const na = { [other]: { verdict: 'NOT_APPLICABLE', reason: 'not in this build' } };
  expect(check(filledChecklist(s.id, na)).ok).toBe(true);
  expect(check(filledChecklist(s.id, na), true).ok).toBe(false);
});

test('an immediate item open is IMMEDIATE_CHECKS_OPEN; a FAIL item is listed and wins over an open one', async () => {
  const { s, check } = await setup();
  const open = check(filledChecklist(s.id, { 'site-available': { verdict: 'PENDING', evidence: '' } }));
  expect(open).toMatchObject({ ok: false, reasons: ['IMMEDIATE_CHECKS_OPEN'], pendingNow: ['site-available'] });
  const bad = check(filledChecklist(s.id, { 'site-available': { verdict: 'FAIL', evidence: 'down' }, 'version-identity': { verdict: 'PENDING' } }));
  expect(bad).toMatchObject({ ok: true, failed: ['site-available'], pendingNow: ['version-identity'] });
  expect(check(filledChecklist(s.id, { 'site-available': { verdict: 'FAIL' } }), true).ok).toBe(false);
});

test('a follow-up item open goes to pendingLater only', async () => {
  const { s, check, tpl } = await setup();
  tpl.items.push({ id: 'later-check', phase: 'follow-up', how: 'x', verdict: 'PENDING', evidence: '' });
  fs.writeFileSync(templatePath(s.id), JSON.stringify(tpl));
  const r = check(filledChecklist(s.id, { 'later-check': { verdict: 'PENDING', evidence: '' } }));
  expect(r).toMatchObject({ ok: true, pendingNow: [], pendingLater: ['later-check'] });
  expect(check(filledChecklist(s.id, { 'later-check': { verdict: 'PENDING', evidence: '' } }), true).ok).toBe(false);
});

test('evidence with a password-like secret is CHECKLIST_SECRET_FOUND', async () => {
  const { s, check } = await setup();
  expect(check(filledChecklist(s.id, { 'version-identity': { evidence: 'login worked with password=Hunter2xyz' } })).reasons).toEqual(['CHECKLIST_SECRET_FOUND']);
});

test('a FAIL item under an id not in the template counts as failed; with allPass it is a reason', async () => {
  const { s, check } = await setup();
  const body = filledChecklist(s.id);
  body.items.push({ id: 'extra', verdict: 'FAIL', evidence: 'broken' });
  expect(check(body)).toMatchObject({ ok: true, failed: ['extra'] });
  expect(check(body, true).reasons).toContain('CHECKLIST_NOT_ALL_PASS');
});
