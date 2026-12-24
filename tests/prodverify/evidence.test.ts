import { expect, test } from 'vitest';
import { checklistHints, prodVerdict, type ProdCaseResult } from '../../src/prodverify/evidence.js';
import type { ProdCase } from '../../src/prodverify/plan.js';

const res = (verdict: ProdCaseResult['verdict'], o: Partial<ProdCaseResult> = {}): ProdCaseResult => ({ case: 'C1', pr: 'PR101', item: 'PR101-smoke', verdict, observed: '', ...o });
const plan = (steps: ProdCase['steps'], o: Partial<ProdCase> = {}): ProdCase => ({ id: 'C1', pr: 'PR101', role: '', item: 'PR101-smoke', expected: '', steps, ...o });
const IDS = ['PR101-smoke', 'version-identity', 'site-available', 'extra-check'];
const hint = (hs: { id: string; hint: string }[], id: string) => hs.find((h) => h.id === id)?.hint;

test('prodVerdict: PASS, INCOMPLETE and FAIL precedence', () => {
  expect(prodVerdict([res('PASS'), res('PASS')], 0)).toBe('PASS');
  expect(prodVerdict([], 0)).toBe('INCOMPLETE');
  expect(prodVerdict([res('PASS'), res('NOT_RUN')], 0)).toBe('INCOMPLETE');
  expect(prodVerdict([res('PASS'), res('UNKNOWN')], 0)).toBe('INCOMPLETE');
  expect(prodVerdict([res('FAIL'), res('NOT_RUN')], 0)).toBe('FAIL');
  expect(prodVerdict([res('PASS')], 1)).toBe('INCOMPLETE');
  expect(prodVerdict([res('PASS')], 0, true)).toBe('INCOMPLETE');
  expect(prodVerdict([res('FAIL')], 2, true)).toBe('FAIL');
});

test('hints: expect-path only gives no_hint for the smoke item', () => {
  const p = [plan([{ action: 'goto', url: 'a.aspx' }, { action: 'expect-path', expect: 'a.aspx' }])];
  const h = checklistHints(IDS, [res('PASS')], [], '/login', p);
  expect(hint(h, 'PR101-smoke')).toBe('no_hint');
});

test('hints: expect-text and PASS gives PASS; a FAIL case gives FAIL', () => {
  const p = [plan([{ action: 'goto', url: 'a.aspx' }, { action: 'expect-text', expect: 'x' }])];
  expect(hint(checklistHints(IDS, [res('PASS')], [], '/login', p), 'PR101-smoke')).toBe('PASS');
  expect(hint(checklistHints(IDS, [res('FAIL')], [], '/login', p), 'PR101-smoke')).toBe('FAIL');
  expect(hint(checklistHints(IDS, [res('UNKNOWN')], [], '/login', p), 'PR101-smoke')).toBe('no_hint');
});

test('hints: site-available needs a non-login goto below 400', () => {
  const recs = [{ action: 'goto', path: '/login', status: 200 }];
  expect(hint(checklistHints(IDS, [], recs, '/login', []), 'site-available')).toBe('no_hint');
  expect(hint(checklistHints(IDS, [], [...recs, { action: 'goto', path: '/a.aspx', status: 200 }], '/login', []), 'site-available')).toBe('PASS');
  expect(hint(checklistHints(IDS, [], [{ action: 'goto', path: '/a.aspx', status: 500 }], '/login', []), 'site-available')).toBe('no_hint');
});

test('hints: version-identity and other ids are no_hint; every why says reference', () => {
  const h = checklistHints(IDS, [res('PASS')], [{ action: 'goto', path: '/a', status: 200 }], '/login', []);
  expect(hint(h, 'version-identity')).toBe('no_hint');
  expect(hint(h, 'extra-check')).toBe('no_hint');
  for (const x of h) expect(x.why.length).toBeGreaterThan(0);
});

const EXP = [{ action: 'goto', url: 'a.aspx' }, { action: 'expect-text', expect: 'x' }];

test('hints: a case with an empty item never maps to the smoke item', () => {
  const p = [plan(EXP, { item: '' })];
  expect(hint(checklistHints(IDS, [res('PASS', { item: '' })], [], '/login', p), 'PR101-smoke')).toBe('no_hint');
});

test('hints: with two rows only the covered one gets a hint', () => {
  const ids = ['PR101-smoke-1', 'PR101-smoke-2'];
  const p = [plan(EXP, { item: 'PR101-smoke-1' })];
  const h = checklistHints(ids, [res('PASS', { item: 'PR101-smoke-1' })], [], '/login', p);
  expect([hint(h, 'PR101-smoke-1'), hint(h, 'PR101-smoke-2')]).toEqual(['PASS', 'no_hint']);
});

test('hints: a plain smoke id does not match numbered cases', () => {
  const p = [plan(EXP, { id: 'C1', item: 'PR101-smoke-1' }), plan(EXP, { id: 'C2', item: 'PR101-smoke-2' })];
  const cs = [res('PASS', { case: 'C1', item: 'PR101-smoke-1' }), res('PASS', { case: 'C2', item: 'PR101-smoke-2' })];
  expect(hint(checklistHints(['PR101-smoke'], cs, [], '/login', p), 'PR101-smoke')).toBe('no_hint');
});

test('hints: an invalid login regex fails closed for site-available', () => {
  const recs = [{ action: 'goto', path: '/a.aspx', status: 200 }];
  expect(hint(checklistHints(IDS, [], recs, '(', []), 'site-available')).toBe('no_hint');
});
