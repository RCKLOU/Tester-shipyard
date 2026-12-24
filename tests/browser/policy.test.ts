import { expect, test } from 'vitest';
import { ACTIONS, caseVerdict, checkStep, credentialField, isLoginUrl, MODES, originAllowed, policyFor, prodBase, prodGotoProblem, prodOriginAllowed, prodUrlProblem, safePath, uploadNameProblem } from '../../src/browser/policy.js';

const ALLOWED = ['http://localhost:3000', 'http://127.0.0.1:4000'];

test('T06p originAllowed: listed localhost origins pass, about:blank and empty pass', () => {
  expect(originAllowed(ALLOWED, 'http://localhost:3000/list?x=1')).toBe(true);
  expect(originAllowed(ALLOWED, 'http://127.0.0.1:4000/')).toBe(true);
  expect(originAllowed(ALLOWED, 'about:blank')).toBe(true);
  expect(originAllowed(ALLOWED, '')).toBe(true);
});

test('originAllowed: other hosts, other ports, other schemes and malformed URLs are refused', () => {
  expect(originAllowed(ALLOWED, 'https://example.com/')).toBe(false);
  expect(originAllowed(ALLOWED, 'http://localhost:3001/')).toBe(false);
  expect(originAllowed(ALLOWED, 'https://localhost:3000/')).toBe(false);
  expect(originAllowed(ALLOWED, 'not a url')).toBe(false);
  expect(originAllowed(ALLOWED, '//localhost:3000/')).toBe(false);
});

test('originAllowed: a non-local host is refused even when it is listed', () => {
  expect(originAllowed(['https://example.com'], 'https://example.com/')).toBe(false);
});

test('safePath drops query and fragment; login detection reads the path only', () => {
  expect(safePath('http://localhost:3000/a/b?token=1#x')).toBe('/a/b');
  expect(safePath('nope')).toBe('');
  expect(isLoginUrl('/(login|signin)\\b', 'http://localhost:3000/Login.aspx')).toBe(true);
  expect(isLoginUrl('/(login|signin)\\b', 'http://localhost:3000/home?next=/login')).toBe(false);
  expect(isLoginUrl('(', 'http://localhost:3000/login')).toBe(false);
});

test('credentialField: password, otp, token-like attributes or selectors are refused', () => {
  expect(credentialField('password pw pw', '#pw')).toBe(true);
  expect(credentialField('text otp otp-code ', '#x')).toBe(true);
  expect(credentialField('text q q', '#密碼')).toBe(true);
  expect(credentialField('text area area', '#area')).toBe(false);
});

test('checkStep: unknown action, bad selector, credential selector and long value are refused', () => {
  expect(checkStep({ action: 'wave' })).toEqual({ ok: false, detail: 'UNKNOWN_ACTION wave' });
  expect(checkStep({ action: 'click', selector: 'a\nb' })).toEqual({ ok: false, detail: 'BAD_SELECTOR' });
  const pw = checkStep({ action: 'fill', selector: 'input[type=password]', value: 'x' });
  expect(pw.ok).toBe(false);
  expect(!pw.ok && pw.detail).toMatch(/^CREDENTIAL_FIELD/);
  expect(checkStep({ action: 'fill', selector: '#q', value: 'x'.repeat(201) })).toEqual({ ok: false, detail: 'VALUE_TOO_LONG' });
  expect(checkStep({ action: 'fill', selector: '#q', value: 'ok' })).toEqual({ ok: true });
  expect(checkStep({ action: 'goto', url: '/a' })).toEqual({ ok: true });
});

test('M2 checkStep refuses press into a credential selector the way it refuses fill', () => {
  const pw = checkStep({ action: 'press', selector: 'input[type=password]', value: 'a' });
  expect(pw.ok).toBe(false);
  expect(!pw.ok && pw.detail).toMatch(/^CREDENTIAL_FIELD/);
  expect(checkStep({ action: 'press', selector: '#q', value: 'Enter' })).toEqual({ ok: true });
});

test('uploadNameProblem accepts bare names only', () => {
  expect(uploadNameProblem('a.csv')).toBeNull();
  expect(uploadNameProblem('../a.csv')).toMatch(/UPLOAD_BAD_NAME/);
  expect(uploadNameProblem('d/a.csv')).toMatch(/UPLOAD_BAD_NAME/);
});

test('caseVerdict: FAIL beats blocked; blocked and no assertion are UNKNOWN; assertions alone pass', () => {
  expect(caseVerdict([{ action: 'expect-visible', result: 'FAIL', detail: 'x' }, { action: 'goto', result: 'BLOCKED' }], true).verdict).toBe('FAIL');
  expect(caseVerdict([{ action: 'goto', result: 'NEED_USER', detail: 'LOGIN_REQUIRED' }], true).verdict).toBe('UNKNOWN');
  expect(caseVerdict([{ action: 'goto', result: 'PASS' }], true).verdict).toBe('UNKNOWN');
  const ok = caseVerdict([{ action: 'goto', result: 'PASS' }, { action: 'expect-path', result: 'PASS' }], false);
  expect(ok.verdict).toBe('PASS');
  expect(ok.observed).toContain('headless');
});

test('policyFor test: full action list, step and --only allowed, status recorded only, origin rule unchanged', () => {
  expect(MODES).toContain('prod-readonly');
  const p = policyFor('test');
  expect(p.mode).toBe('test');
  expect(p.actions).toEqual(ACTIONS);
  expect(p.allowStep).toBe(true);
  expect(p.allowOnly).toBe(true);
  expect(p.failOnStatus).toBe(false);
  expect(p.gotoProblem('/anything?x=1')).toBeNull();
  for (const u of ['http://localhost:3000/list?x=1', 'http://127.0.0.1:4000/', 'about:blank', '', 'https://example.com/', 'http://localhost:3001/', 'https://localhost:3000/', 'not a url', '//localhost:3000/']) {
    expect(p.originAllowed(ALLOWED, u)).toBe(originAllowed(ALLOWED, u));
  }
  expect(p.originAllowed(['https://example.com'], 'https://example.com/')).toBe(false);
});

test('prodUrlProblem: https and local http pass', () => {
  expect(prodUrlProblem('https://example.test/app/')).toBeNull();
  expect(prodUrlProblem('http://localhost:8080/app/')).toBeNull();
  expect(prodUrlProblem('http://127.0.0.1/')).toBeNull();
});

test('prodUrlProblem: plain http on a real host is NOT_HTTPS', () => {
  expect(prodUrlProblem('http://example.test/')).toBe('PROD_URL_NOT_HTTPS');
});

test('prodUrlProblem: userinfo, query, fragment, other schemes and junk are INVALID', () => {
  expect(prodUrlProblem('https://u:p' + '@' + 'example.test/')).toBe('PROD_URL_INVALID');
  expect(prodUrlProblem('https://example.test/?a=1')).toBe('PROD_URL_INVALID');
  expect(prodUrlProblem('https://example.test/?')).toBe('PROD_URL_INVALID');
  expect(prodUrlProblem('https://example.test/#')).toBe('PROD_URL_INVALID');
  expect(prodUrlProblem('https://example.test/#x')).toBe('PROD_URL_INVALID');
  expect(prodUrlProblem('ftp://example.test/')).toBe('PROD_URL_INVALID');
  expect(prodUrlProblem('not a url')).toBe('PROD_URL_INVALID');
});

test('prodBase: a last segment with a dot is dropped, others kept', () => {
  expect(prodBase('https://example.test/app/Default.aspx')).toEqual({ base: 'https://example.test/app/', origin: 'https://example.test' });
  expect(prodBase('https://example.test/app').base).toBe('https://example.test/app/');
  expect(prodBase('https://example.test').base).toBe('https://example.test/');
});

test('prodGotoProblem: plain relative paths pass', () => {
  expect(prodGotoProblem('Orders/List.aspx')).toBeNull();
  expect(prodGotoProblem('index.html')).toBeNull();
});

test.each(['', '/x', '../x', 'a/../b', 'a//b', 'a?b=1', 'a#b', 'a\\b', '%2e%2e/admin', '%2E%2E/x', 'a%2fb', 'a%5cb', 'https://other.test/', '//other.test/x'])(
  'prodGotoProblem: %j is PROD_GOTO_INVALID',
  (rel) => {
    expect(prodGotoProblem(rel)).toBe('PROD_GOTO_INVALID');
  },
);

test('prodOriginAllowed: login phase allows main and login origins, case phase main only, third origins never', () => {
  const main = 'https://example.test';
  const login = ['https://sso.example.test'];
  expect(prodOriginAllowed(main, login, 'https://example.test/a', 'login')).toBe(true);
  expect(prodOriginAllowed(main, login, 'https://sso.example.test/x', 'login')).toBe(true);
  expect(prodOriginAllowed(main, login, 'https://example.test/a', 'case')).toBe(true);
  expect(prodOriginAllowed(main, login, 'https://sso.example.test/x', 'case')).toBe(false);
  expect(prodOriginAllowed(main, login, 'https://evil.test/', 'login')).toBe(false);
  expect(prodOriginAllowed(main, login, 'https://evil.test/', 'case')).toBe(false);
  expect(prodOriginAllowed(main, login, 'not a url', 'login')).toBe(false);
});

test('policyFor prod-readonly: eight read-only actions, no step or --only, status fails, main origin only', () => {
  const p = policyFor('prod-readonly');
  expect(p.mode).toBe('prod-readonly');
  expect([...p.actions]).toEqual(['goto', 'expect-visible', 'expect-hidden', 'expect-text', 'expect-count', 'expect-path', 'expect-dialog', 'check-login']);
  for (const a of ['click', 'select', 'fill', 'upload', 'press']) {
    expect(p.actions).not.toContain(a);
    expect(checkStep({ action: a }, p.actions).ok).toBe(false);
  }
  expect(p.allowStep).toBe(false);
  expect(p.allowOnly).toBe(false);
  expect(p.failOnStatus).toBe(true);
  expect(p.gotoProblem('a?b=1')).toBe('PROD_GOTO_INVALID');
  expect(p.gotoProblem('a/b.aspx')).toBeNull();
  const allowed = ['https://example.test', 'https://sso.example.test'];
  expect(p.originAllowed(allowed, 'about:blank')).toBe(true);
  expect(p.originAllowed(allowed, 'https://example.test/x')).toBe(true);
  expect(p.originAllowed(allowed, 'https://sso.example.test/x')).toBe(false);
  expect(p.originAllowed(allowed, 'https://evil.test/')).toBe(false);
});

test('forcedHeadless: only under vitest with SHIPYARD_TEST_HEADLESS=1', async () => {
  const { forcedHeadless } = await import('../../src/browser/session.js');
  expect(forcedHeadless({ VITEST: 'true', SHIPYARD_TEST_HEADLESS: '1' })).toBe(true);
  expect(forcedHeadless({ SHIPYARD_TEST_HEADLESS: '1' })).toBe(false);
  expect(forcedHeadless({ VITEST: 'true', SHIPYARD_TEST_HEADLESS: '0' })).toBe(false);
  expect(forcedHeadless({ VITEST: 'true' })).toBe(false);
});
