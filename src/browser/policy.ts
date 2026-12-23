// Browser policy: the origin and step rules as pure functions. No Playwright import, so tests load it alone.
import { reason, t } from '../i18n/index.js';

// Spec 5.6. 'prod-readonly' opens only through `commands/browser.ts`, after `checkProdApproval` accepts a valid confirmation.

export const MODES = ['test', 'prod-readonly'] as const;
export type BrowserMode = (typeof MODES)[number];

export const ACTIONS = [
  'goto', 'click', 'select', 'fill', 'upload', 'press',
  'expect-visible', 'expect-hidden', 'expect-text', 'expect-count', 'expect-path', 'expect-dialog', 'check-login',
] as const;

const SAFE_SELECTOR = /^[^\r\n]{1,300}$/;
const SECRET_FIELD = /(pass|pwd|otp|captcha|token|secret|驗證碼|密碼)/i;
const LOCAL_HOSTS = ['localhost', '127.0.0.1'];
export const MAX_FILL_LENGTH = 200;
export const DEFAULT_LOGIN_REGEX = '/(login|signin)\\b';

/** Test sessions open only localhost origins that were listed up front; `about:blank` is always fine. */
export function originAllowed(allowed: string[], url: string): boolean {
  if (!url || url === 'about:blank') return true;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (!LOCAL_HOSTS.includes(u.hostname)) return false;
  return allowed.includes(u.origin);
}

/** What a session may do in one mode. `session.ts` asks the policy and never compares the mode name. */
export interface ModePolicy {
  mode: BrowserMode;
  actions: readonly string[];
  originAllowed(allowed: string[], url: string): boolean;
  /** null = fine; a problem text otherwise. */
  gotoProblem(raw: string): string | null;
  allowStep: boolean;
  allowOnly: boolean;
  /** HTTP status >= 400 on a goto is a FAIL. */
  failOnStatus: boolean;
  /** The session must be a visible window (the person logs in there). */
  requireHeaded: boolean;
  /** Only one open session of this mode per run. */
  singleSessionPerRun: boolean;
  /** A detached guard process watches the browser for the whole session (see prod-guard.ts). */
  navGuard: boolean;
  /** A page found off its allowed origin is sent to about:blank. Prod leaves it in place so a manual login survives. */
  blankOnViolation: boolean;
  /** run-cases checks the page origin after every step, so the last step of a case is checked too. */
  checkAfterStep: boolean;
  /** null = the base URL is usable; a reason code otherwise. Test mode has no base. */
  baseProblem(raw: string): string | null;
  /** The origins a session may stay on, from the --allow list and the base URL. */
  allowedOrigins(allow: string[], base: string): string[];
}

const TEST_POLICY: ModePolicy = {
  mode: 'test',
  actions: ACTIONS,
  originAllowed,
  gotoProblem: () => null,
  allowStep: true,
  allowOnly: true,
  failOnStatus: false,
  requireHeaded: false,
  singleSessionPerRun: false,
  navGuard: false,
  blankOnViolation: true,
  checkAfterStep: false,
  baseProblem: () => null,
  allowedOrigins: (allow) => allow,
};

/** Production read-only: no click, fill or other input actions. */
export const PROD_ACTIONS = [
  'goto', 'expect-visible', 'expect-hidden', 'expect-text', 'expect-count', 'expect-path', 'expect-dialog', 'check-login',
] as const;

/** Reason code when a production URL is unusable, or null. `http:` is allowed only for localhost and 127.0.0.1. */
export function prodUrlProblem(raw: string): 'PROD_URL_INVALID' | 'PROD_URL_NOT_HTTPS' | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return 'PROD_URL_INVALID';
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return 'PROD_URL_INVALID';
  if (u.username || u.password || u.search || u.hash || raw.includes('?') || raw.includes('#')) return 'PROD_URL_INVALID';
  if (u.protocol === 'http:' && !LOCAL_HOSTS.includes(u.hostname)) return 'PROD_URL_NOT_HTTPS';
  return null;
}

/** The base every relative `goto` resolves against. The base ends with '/'; a last segment with a '.' (a file such as Default.aspx) is dropped. */
export function prodBase(raw: string): { base: string; origin: string } {
  const u = new URL(raw);
  const segs = u.pathname.split('/');
  if (segs[segs.length - 1].includes('.')) segs.pop();
  let path = segs.join('/');
  if (!path.endsWith('/')) path += '/';
  return { base: u.origin + path, origin: u.origin };
}

/** PROD_GOTO_INVALID unless `rel` is a plain relative path: no leading '/', '..', '//', '\', '?', '#', scheme or control characters. */
export function prodGotoProblem(rel: string): string | null {
  const bad =
    rel === '' ||
    rel.startsWith('/') ||
    /[?#\\\u0000-\u001f]/.test(rel) ||
    /%2e|%2f|%5c/i.test(rel) ||
    rel.includes('//') ||
    rel.split('/').includes('..') ||
    /^[a-z][a-z0-9+.-]*:/i.test(rel);
  return bad ? 'PROD_GOTO_INVALID' : null;
}

/** Login phase: the main origin and the listed login origins. Case phase: the main origin only. */
export function prodOriginAllowed(main: string, login: string[], url: string, phase: 'login' | 'case'): boolean {
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    return false;
  }
  if (origin === main) return true;
  return phase === 'login' && login.includes(origin);
}

const PROD_POLICY: ModePolicy = {
  mode: 'prod-readonly',
  actions: PROD_ACTIONS,
  // Login origins are handled by the navigation guard in the session, so this checks the main origin only.
  originAllowed: (allowed, url) => url === 'about:blank' || prodOriginAllowed(allowed[0] ?? '', [], url, 'case'),
  gotoProblem: prodGotoProblem,
  allowStep: false,
  allowOnly: false,
  failOnStatus: true,
  requireHeaded: true,
  singleSessionPerRun: true,
  navGuard: true,
  blankOnViolation: false,
  checkAfterStep: true,
  baseProblem: prodUrlProblem,
  allowedOrigins: (_allow, base) => [prodBase(base).origin],
};

export function policyFor(mode: BrowserMode): ModePolicy {
  return mode === 'test' ? TEST_POLICY : PROD_POLICY;
}

/** The path of a URL, never the query or fragment (they can carry tokens). '' when unparsable. */
export function safePath(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return '';
  }
}

/** True when the URL path matches the project's login regex (`smoke.login_url_regex`). */
export function isLoginUrl(loginRegex: string, url: string): boolean {
  try {
    return new RegExp(loginRegex, 'i').test(safePath(url));
  } catch {
    return false;
  }
}

/** True when the selector text alone says the field holds a credential (for example `input[type=password]`). */
export function credentialSelector(selector: string): boolean {
  return SECRET_FIELD.test(selector);
}

/** `attrs` is `type name id autocomplete` of the element, joined with spaces. */
export function credentialField(attrs: string, selector: string): boolean {
  return /password/i.test(attrs) || SECRET_FIELD.test(attrs) || SECRET_FIELD.test(selector);
}

export interface StepInput {
  action?: string;
  selector?: string;
  value?: string;
  url?: string;
  expect?: string;
}

export type StepCheck = { ok: true } | { ok: false; detail: string };

/** The checks that need no page: action known, selector well formed, no credential typing, value length. */
export function checkStep(s: StepInput, actions: readonly string[] = ACTIONS): StepCheck {
  const action = s.action ?? '';
  if (!actions.includes(action)) return { ok: false, detail: `UNKNOWN_ACTION ${action}` };
  if (s.selector !== undefined && !SAFE_SELECTOR.test(s.selector)) return { ok: false, detail: 'BAD_SELECTOR' };
  // `press` types printable keys too, so it gets the same credential check as `fill`.
  if (action === 'press' && credentialSelector(s.selector ?? '')) return { ok: false, detail: credentialRefusal() };
  if (action === 'fill') {
    if (credentialSelector(s.selector ?? '')) return { ok: false, detail: credentialRefusal() };
    if (String(s.value ?? '').length > MAX_FILL_LENGTH) return { ok: false, detail: 'VALUE_TOO_LONG' };
  }
  return { ok: true };
}

/** The refusal text for typing into a credential field; built per call so it follows the current locale. */
export const credentialRefusal = (): string => reason('CREDENTIAL_FIELD', 'env.credentialField');

/** A bare file name for `<run>/testing/upload`; the problem text or null. */
export function uploadNameProblem(name: string): string | null {
  if (!/^[^\\/:*?"<>|\r\n]{1,120}$/.test(name) || name.includes('..')) {
    return reason('UPLOAD_BAD_NAME', 'env.uploadBadName');
  }
  return null;
}

export type Verdict = 'PASS' | 'FAIL' | 'UNKNOWN';

export interface StepRecord {
  case?: string;
  pr?: string;
  role?: string;
  item?: string;
  action?: string;
  result?: string;
  detail?: string;
  path?: string;
  status?: number;
}

/** Any FAIL is FAIL; a blocked or login-stopped step, or no `expect-*` step, is UNKNOWN; else PASS. */
export function caseVerdict(steps: StepRecord[], headed: boolean): { verdict: Verdict; observed: string } {
  const fail = steps.find((s) => s.result === 'FAIL');
  if (fail) return { verdict: 'FAIL', observed: t('env.observedFail', { detail: fail.detail ?? '' }) };
  const blocked = steps.find((s) => s.result === 'BLOCKED' || s.result === 'NEED_USER');
  if (blocked) return { verdict: 'UNKNOWN', observed: t('env.observedBlocked', { detail: blocked.detail ?? '' }) };
  const asserts = steps.filter((s) => String(s.action).startsWith('expect'));
  if (asserts.length === 0) return { verdict: 'UNKNOWN', observed: t('env.observedNoAssertion') };
  return { verdict: 'PASS', observed: t('env.observedPass', { count: asserts.length, mode: headed ? 'headed' : 'headless' }) };
}
