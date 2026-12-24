// Playwright browser session (REF3 2.1). One Chromium per session, started detached and driven step by step over CDP.
// Privacy: page text, DOM, cookies, storage, screenshots, video and trace are never written or returned. Outputs and
// steps.jsonl carry selectors, action names, URL paths, status codes and the caller's own expected strings only.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Locator, type Page } from 'playwright';
import { killIfSameProcess, processStart } from '../core/exec.js';
import { protectDeep, protectText } from '../core/redact.js';
import { reason, t } from '../i18n/index.js';
import type { Result, Status } from '../core/result.js';
import type { Run } from '../core/run.js';
import { appendEvent, readJson, writeJsonAtomic } from '../core/store.js';
import { caseVerdict, checkStep, type BrowserMode, credentialField, credentialRefusal, isLoginUrl, MAX_FILL_LENGTH, policyFor, prodBase, safePath, uploadNameProblem, type StepInput, type StepRecord } from './policy.js';

const now = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const PW_VERSION = (createRequire(import.meta.url)('playwright/package.json') as { version: string }).version;

export interface SessionJson {
  run_id: string;
  session: string;
  mode: BrowserMode;
  browser_pid: number;
  browser_start: string;
  port: number;
  allowed_origins: string[];
  login_url_regex: string;
  slow_mo_ms: number;
  headed: boolean;
  /** True when a headed window was hidden only by the test suite (`forcedHeadless`); absent in older files. */
  window_hidden?: boolean;
  playwright_version: string;
  browser: string;
  package_sha256: string;
  started_at: string;
  /** Production sessions only; test-mode files do not carry the four fields below. */
  login_origins?: string[];
  base_url?: string;
  /** The confirmation (approval binding) and cases file the session was opened under. */
  approval_binding?: string;
  cases_sha256?: string;
  guard_pid?: number;
  guard_start?: string;
  /** Set at close: counted from steps.jsonl. */
  blocked_navigations?: number;
  /** Set at close when the guard process had died: the session counts as incomplete. */
  guard_down?: boolean;
  closed_at?: string;
}

export interface OpenOptions {
  mode?: BrowserMode;
  url: string;
  allow: string[];
  loginRegex: string;
  slowMo: number;
  headless: boolean;
  packageSha: string;
  loginOrigins: string[];
  /** Production base URL every relative goto resolves against. '' in test mode. */
  base: string;
  /** Production only: the confirmation the session opens under, kept in session.json. */
  approvalBinding?: string;
  casesSha256?: string;
}

export interface StepArgs extends StepInput {
  case?: string;
  pr?: string;
  role?: string;
  item?: string;
  sha256?: string;
}

interface StepOutcome {
  result: 'PASS' | 'FAIL' | 'BLOCKED';
  detail?: string;
  status?: number;
  login?: boolean;
}

const sessionDir = (run: Run, session: string): string => path.join(run.dir, 'browser', session);
const sessionFile = (dir: string): string => path.join(dir, 'session.json');
const stepsFile = (dir: string): string => path.join(dir, 'steps.jsonl');
const WAIT_MS = 30000;
const NAV_MS = 90000;

const out = (action: string, status: Status, extra: Record<string, unknown> = {}): Result => ({ command: 'browser', action, status, ...protectDeep(extra) });
const blocked = (action: string, why: string, extra: Record<string, unknown> = {}): Result => out(action, 'BLOCKED', { reasons: [why], ...extra });

/** The attributes credential detection looks at: type, name, id, autocomplete. */
const fieldAttrs = (l: Locator): Promise<string> =>
  l.evaluate((el) => {
    const e = el as HTMLInputElement;
    return [e.type || '', e.name || '', e.id || '', e.getAttribute('autocomplete') || ''].join(' ');
  });

function appendStep(dir: string, rec: Record<string, unknown>): void {
  fs.appendFileSync(stepsFile(dir), `${JSON.stringify(protectDeep(rec))}\n`, 'utf8');
}

function loadSession(dir: string): SessionJson | null {
  return readJson<SessionJson>(sessionFile(dir));
}

/** Connects over CDP, runs `fn` on the session's page and disconnects; the browser itself keeps running. */
async function withPage<T>(sess: SessionJson, fn: (page: Page, browser: Browser) => Promise<T>): Promise<T> {
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${sess.port}`, { timeout: 15000 });
  try {
    const ctx = browser.contexts()[0] ?? (await browser.newContext());
    const page = ctx.pages().find((p) => !p.url().startsWith('devtools://')) ?? (await ctx.newPage());
    return await fn(page, browser);
  } finally {
    await browser.close().catch(() => undefined);
  }
}

/** Blocked navigations are counted from steps.jsonl, which only the guard process appends to. */
function countBlocked(dir: string): number {
  try {
    return fs.readFileSync(stepsFile(dir), 'utf8').split('\n').filter((l) => l.includes('PROD_NAVIGATION_BLOCKED')).length;
  } catch {
    return 0;
  }
}

function guardAlive(sess: SessionJson): boolean {
  if (!sess.guard_pid) return false;
  try {
    process.kill(sess.guard_pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A prod session whose guard process is gone is unguarded: every command stops. */
const guardDown = (sess: SessionJson): boolean => policyFor(sess.mode).navGuard && !guardAlive(sess);

export const GUARD_MIN_NODE = '20.10.0';

/** True when `version` is older than 20.10.0, the first Node 20 with --experimental-websocket (the guard needs it). */
export function nodeTooOld(version: string): boolean {
  const [a = 0, b = 0, c = 0] = version.split('.').map((x) => parseInt(x, 10) || 0);
  const [x, y, z] = GUARD_MIN_NODE.split('.').map((n) => parseInt(n, 10)) as [number, number, number];
  return a !== x ? a < x : b !== y ? b < y : c < z;
}

/** The guard script, compiled next to this file (dist) or run through tsx when the tests load the TypeScript sources. */
export function guardCommand(): { args: string[]; cwd: string } {
  const here = fileURLToPath(import.meta.url);
  const ts = here.endsWith('.ts');
  const file = path.join(path.dirname(here), ts ? 'prod-guard.ts' : 'prod-guard.js');
  const major = parseInt(process.versions.node.split('.')[0] ?? '0', 10);
  return { args: [...(major < 22 ? ['--experimental-websocket'] : []), ...(ts ? ['--import', 'tsx'] : []), file], cwd: path.dirname(here) };
}

async function loginShown(sess: SessionJson, page: Page): Promise<boolean> {
  return isLoginUrl(sess.login_url_regex, page.url()) || (await page.locator('input[type=password]').first().isVisible().catch(() => false));
}

const rmProfile = (dir: string): void => fs.rmSync(path.join(dir, 'profile'), { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });

async function waitGone(pid: number, ms: number): Promise<void> {
  for (let i = 0; i < ms / 100; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await sleep(100);
  }
}

/** Test suite only: under vitest, SHIPYARD_TEST_HEADLESS=1 hides every browser window. A real CLI run never sets VITEST. */
export function forcedHeadless(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.VITEST) && env.SHIPYARD_TEST_HEADLESS === '1';
}

export async function openSession(run: Run, session: string, o: OpenOptions): Promise<Result> {
  const dir = sessionDir(run, session);
  if (fs.existsSync(sessionFile(dir))) return blocked('open', reason('SESSION_EXISTS', 'env.sessionExists'));
  const mode: BrowserMode = o.mode ?? 'test';
  const policy = policyFor(mode);
  if (policy.requireHeaded && o.headless) return blocked('open', 'PROD_HEADED_REQUIRED');
  if (policy.navGuard && nodeTooOld(process.versions.node)) return blocked('open', reason('PROD_NODE_TOO_OLD', 'env.prodNodeTooOld', { min: GUARD_MIN_NODE }));
  if (policy.singleSessionPerRun) {
    const root = path.join(run.dir, 'browser');
    for (const name of fs.existsSync(root) ? fs.readdirSync(root) : []) {
      const other = loadSession(path.join(root, name));
      if (other && !other.closed_at && policyFor(other.mode).singleSessionPerRun) return blocked('open', 'PROD_SESSION_OPEN');
    }
  }
  const baseBad = policy.baseProblem(o.base);
  if (baseBad) return blocked('open', baseBad);
  const allowed = policy.allowedOrigins(o.allow, o.base);
  if (!policy.originAllowed(allowed, o.url)) return blocked('open', reason('URL_NOT_ALLOWED', 'env.urlNotAllowedOpen'));
  const exe = chromium.executablePath();
  if (!fs.existsSync(exe)) return blocked('open', reason('BROWSER_NOT_INSTALLED', 'env.browserNotInstalled'));

  // A reopened name starts clean: the old close marker would otherwise pass for this still-open session.
  if (policy.navGuard) fs.rmSync(path.join(dir, 'session.closed.json'), { force: true });
  fs.mkdirSync(path.join(dir, 'profile'), { recursive: true });
  const args = ['--remote-debugging-port=0', `--user-data-dir=${path.join(dir, 'profile')}`, '--no-first-run', '--no-default-browser-check', '--disable-sync'];
  // `headed` in session.json keeps what was asked for; only the window is hidden.
  const hidden = o.headless || forcedHeadless();
  if (hidden) args.push('--headless=new');
  else args.push('--start-maximized');
  const child = spawn(exe, [...args, 'about:blank'], { detached: true, stdio: 'ignore', windowsHide: hidden });
  child.on('error', () => undefined);
  child.unref();
  const pid = child.pid ?? 0;
  const portFile = path.join(dir, 'profile', 'DevToolsActivePort');
  let port = 0;
  for (let i = 0; i < 60 && !port; i++) {
    await sleep(250);
    if (fs.existsSync(portFile)) port = parseInt(fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0] ?? '', 10) || 0;
  }
  // The process was started just now, so its identity is certain until we record it.
  let guardPid = 0;
  let guardStart = '';
  const abandon = async (): Promise<void> => {
    if (guardPid) {
      killIfSameProcess(guardPid, guardStart);
      await waitGone(guardPid, 3000);
    }
    if (pid) {
      killIfSameProcess(pid, start);
      await waitGone(pid, 3000);
    }
    fs.rmSync(sessionFile(dir), { force: true });
    // A retry with the same session name must not see this attempt's guard marker or step lines.
    fs.rmSync(path.join(dir, 'guard.ready'), { force: true });
    fs.rmSync(path.join(dir, 'case.phase'), { force: true });
    fs.rmSync(stepsFile(dir), { force: true });
    rmProfile(dir);
  };
  const start = pid ? processStart(pid) : '';
  if (!port) {
    await abandon();
    return blocked('open', reason('BROWSER_START_FAILED', 'env.browserStartFailed'));
  }

  const sess: SessionJson = {
    run_id: run.task.run_id,
    session,
    mode,
    browser_pid: pid,
    browser_start: start,
    port,
    allowed_origins: allowed,
    login_url_regex: o.loginRegex,
    slow_mo_ms: o.slowMo,
    headed: !o.headless,
    window_hidden: !o.headless && forcedHeadless(),
    playwright_version: PW_VERSION,
    browser: 'chromium',
    package_sha256: o.packageSha,
    started_at: now(),
    ...(policy.navGuard ? { login_origins: o.loginOrigins, base_url: o.base, approval_binding: o.approvalBinding ?? '', cases_sha256: o.casesSha256 ?? '' } : {}),
  };
  writeJsonAtomic(sessionFile(dir), sess);
  if (policy.navGuard) {
    // The guard must hold its connection before the first navigation, and it keeps it between commands.
    fs.rmSync(path.join(dir, 'guard.ready'), { force: true });
    fs.rmSync(path.join(dir, 'case.phase'), { force: true }); // a new session starts in the login phase
    fs.rmSync(stepsFile(dir), { force: true }); // a new session starts with an empty history
    const g = guardCommand();
    const gp = spawn(process.execPath, [...g.args, String(port), dir, prodBase(o.base).origin, JSON.stringify(o.loginOrigins), String(pid), start], { cwd: g.cwd, detached: true, stdio: 'ignore', windowsHide: true });
    gp.on('error', () => undefined);
    gp.unref();
    guardPid = gp.pid ?? 0;
    guardStart = guardPid ? processStart(guardPid) : '';
    sess.guard_pid = guardPid;
    sess.guard_start = guardStart;
    writeJsonAtomic(sessionFile(dir), sess);
    const ready = path.join(dir, 'guard.ready');
    for (let i = 0; i < 120 && !fs.existsSync(ready) && guardAlive(sess); i++) await sleep(250);
    if (!fs.existsSync(ready) || !guardAlive(sess)) {
      await abandon();
      return blocked('open', 'PROD_GUARD_DOWN');
    }
  }
  try {
    const result = await withPage(sess, async (page, browser) => {
      sess.browser = `chromium ${browser.version()}`;
      writeJsonAtomic(sessionFile(dir), sess);
      await page.goto(o.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      const login = await loginShown(sess, page);
      appendStep(dir, { at: now(), action: 'open', path: safePath(page.url()), result: login ? 'NEED_USER' : 'PASS' });
      return { login, p: safePath(page.url()) };
    });
    appendEvent(run.dir, 'browser-open', { session, headed: sess.headed });
    const base = { session, headed: sess.headed, mode, path: result.p, browser: sess.browser, playwright: PW_VERSION };
    if (result.login) {
      return out('open', 'NEED_USER', { ...base, needs: [reason('LOGIN_REQUIRED', 'env.loginRequiredOpen')] });
    }
    return out('open', 'PASS', base);
  } catch (e) {
    // A failed open must not leave a half session behind (the next open would hit SESSION_EXISTS).
    await abandon();
    const line = String((e as Error).message ?? e).split('\n')[0]!.slice(0, 160);
    return blocked('open', reason('SITE_UNREACHABLE', 'env.siteUnreachable', { line: protectText(line) }));
  }
}

interface Guarded {
  stop: Result | null;
}

/** Runs before every step and after a passing `step`: the page must stay on an allowed origin and off the login page. */
async function guard(sess: SessionJson, dir: string, page: Page, meta: Record<string, unknown>): Promise<Guarded> {
  if (!policyFor(sess.mode).originAllowed(sess.allowed_origins, page.url())) {
    appendStep(dir, { ...meta, at: now(), result: 'BLOCKED', detail: 'URL_NOT_ALLOWED' });
    if (policyFor(sess.mode).blankOnViolation) await page.goto('about:blank').catch(() => undefined);
    return { stop: blocked('step', reason('URL_NOT_ALLOWED', 'env.urlNotAllowedGuard')) };
  }
  if (meta.action !== 'check-login' && (await loginShown(sess, page))) {
    appendStep(dir, { ...meta, at: now(), result: 'NEED_USER', detail: 'LOGIN_REQUIRED' });
    return { stop: out('step', 'NEED_USER', { needs: [reason('LOGIN_REQUIRED', 'env.loginRequiredStep')] }) };
  }
  return { stop: null };
}

/** The upload file must sit in `<run>/testing/upload` and match the sha256 the confirmed plan holds. */
function uploadFile(runDir: string, s: StepArgs): { file: string } | { error: string } {
  const name = String(s.value ?? '');
  const bad = uploadNameProblem(name);
  if (bad) return { error: bad };
  const root = path.join(runDir, 'testing', 'upload');
  let real: string;
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(root);
    real = fs.realpathSync(path.join(root, name));
  } catch {
    return { error: reason('UPLOAD_FILE_MISSING', 'env.uploadFileMissing', { name }) };
  }
  const same = (a: string, b: string): boolean => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (!same(realRoot, path.resolve(root)) || !same(path.dirname(real), realRoot)) return { error: 'UPLOAD_OUTSIDE_RUN' };
  const sha = crypto.createHash('sha256').update(fs.readFileSync(real)).digest('hex');
  if (!s.sha256 || sha !== String(s.sha256).toLowerCase()) return { error: reason('UPLOAD_CHANGED', 'env.uploadChanged', { name }) };
  return { file: real };
}

// Dialog text stays in this process's memory only. Alerts are accepted; confirm, prompt and beforeunload are dismissed
// so a smoke step can never approve a delete or a leave-page question.
const seenDialogs: string[] = [];
function watchDialogs(page: Page): void {
  seenDialogs.length = 0;
  page.on('dialog', (d) => {
    seenDialogs.push(d.message());
    (d.type() === 'alert' ? d.accept() : d.dismiss()).catch(() => undefined);
  });
}

async function highlight(loc: ReturnType<Page['locator']>): Promise<void> {
  await loc
    .evaluate((el) => {
      const e = el as HTMLElement;
      e.scrollIntoView({ block: 'center' });
      e.style.outline = '3px solid #e8590c';
      e.style.outlineOffset = '2px';
    })
    .catch(() => undefined);
}

async function runStep(sess: SessionJson, runDir: string, page: Page, s: StepArgs): Promise<StepOutcome> {
  const sel = s.selector;
  const wait = WAIT_MS;
  const loc = sel ? page.locator(sel).first() : null;
  const need = (): ReturnType<Page['locator']> => {
    if (!loc) throw new Error('NO_SELECTOR');
    return loc;
  };
  switch (s.action) {
    case 'goto': {
      if (!s.url) return { result: 'BLOCKED', detail: 'BAD_URL' };
      const policy = policyFor(sess.mode);
      let target: URL;
      try {
        target = new URL(s.url, sess.base_url || (page.url() === 'about:blank' ? sess.allowed_origins[0] : page.url()));
      } catch {
        return { result: 'BLOCKED', detail: 'URL_NOT_ALLOWED' };
      }
      // Defense in depth: a production goto never leaves the base path.
      if (sess.base_url && !target.href.startsWith(sess.base_url)) return { result: 'BLOCKED', detail: 'PROD_GOTO_INVALID' };
      if (target.username || target.password || !policy.originAllowed(sess.allowed_origins, target.toString())) return { result: 'BLOCKED', detail: 'URL_NOT_ALLOWED' };
      const resp = await page.goto(target.toString(), { waitUntil: 'domcontentloaded', timeout: NAV_MS });
      const status = resp?.status();
      if (status !== undefined && policy.failOnStatus && status >= 400) return { result: 'FAIL', detail: `HTTP_STATUS ${status}`, status };
      return status === undefined ? { result: 'PASS' } : { result: 'PASS', status };
    }
    case 'click': {
      const l = need();
      await l.waitFor({ state: 'visible', timeout: wait });
      await highlight(l);
      await sleep(sess.slow_mo_ms);
      await l.click({ timeout: wait });
      await page.waitForLoadState('domcontentloaded').catch(() => undefined);
      return { result: 'PASS' };
    }
    case 'select': {
      const l = need();
      await l.waitFor({ state: 'visible', timeout: wait });
      await highlight(l);
      await sleep(sess.slow_mo_ms);
      await l.selectOption({ label: String(s.value ?? '') }, { timeout: wait }).catch(async () => l.selectOption(String(s.value ?? ''), { timeout: wait }));
      await page.waitForLoadState('domcontentloaded').catch(() => undefined);
      return { result: 'PASS' };
    }
    case 'fill': {
      const l = need();
      await l.waitFor({ state: 'visible', timeout: wait });
      const attrs = await fieldAttrs(l);
      if (credentialField(attrs, sel ?? '')) return { result: 'BLOCKED', detail: credentialRefusal() };
      if (String(s.value ?? '').length > MAX_FILL_LENGTH) return { result: 'BLOCKED', detail: 'VALUE_TOO_LONG' };
      await highlight(l);
      await sleep(sess.slow_mo_ms);
      await l.fill(String(s.value ?? ''), { timeout: wait });
      return { result: 'PASS' };
    }
    case 'upload': {
      const l = need();
      const f = uploadFile(runDir, s);
      if ('error' in f) return { result: 'BLOCKED', detail: f.error };
      await l.waitFor({ state: 'attached', timeout: wait });
      await highlight(l);
      await sleep(sess.slow_mo_ms);
      await l.setInputFiles(f.file, { timeout: wait });
      return { result: 'PASS' };
    }
    case 'press': {
      const l = need();
      await l.waitFor({ state: 'visible', timeout: wait });
      if (credentialField(await fieldAttrs(l), sel ?? '')) return { result: 'BLOCKED', detail: credentialRefusal() };
      await highlight(l);
      await l.press(String(s.value ?? ''), { timeout: wait });
      await page.waitForLoadState('domcontentloaded').catch(() => undefined);
      return { result: 'PASS' };
    }
    case 'expect-visible': {
      const l = need();
      const ok = await l.waitFor({ state: 'visible', timeout: wait }).then(() => true).catch(() => false);
      if (ok) await highlight(l);
      return ok ? { result: 'PASS' } : { result: 'FAIL', detail: t('env.stepNotVisible', { sel: String(sel) }) };
    }
    case 'expect-hidden': {
      const ok = await need().waitFor({ state: 'hidden', timeout: wait }).then(() => true).catch(() => false);
      return ok ? { result: 'PASS' } : { result: 'FAIL', detail: t('env.stepStillVisible', { sel: String(sel) }) };
    }
    case 'expect-text': {
      const ok = await page
        .waitForFunction(([q, x]) => {
          const el = document.querySelector(q as string) as HTMLInputElement | null;
          return !!el && (el.innerText || el.value || '').includes(x as string);
        }, [sel ?? '', String(s.expect ?? '')], { timeout: wait })
        .then(() => true)
        .catch(() => false);
      if (ok) await highlight(need());
      return ok ? { result: 'PASS' } : { result: 'FAIL', detail: t('env.stepTextNotFound', { sel: String(sel) }) };
    }
    case 'expect-count': {
      const n = await page.locator(sel ?? '').count();
      return n === parseInt(String(s.expect), 10) ? { result: 'PASS' } : { result: 'FAIL', detail: t('env.stepCountMismatch', { n, expect: String(s.expect) }) };
    }
    case 'expect-path': {
      const p = safePath(page.url());
      return new RegExp(String(s.expect ?? ''), 'i').test(p) ? { result: 'PASS' } : { result: 'FAIL', detail: t('env.stepPathMismatch', { path: p }) };
    }
    case 'expect-dialog': {
      const want = String(s.expect ?? '');
      const end = Date.now() + wait;
      let hit = false;
      while (!(hit = seenDialogs.some((m) => m.includes(want))) && Date.now() < end) await sleep(250);
      const n = seenDialogs.length;
      seenDialogs.length = 0;
      return hit ? { result: 'PASS' } : { result: 'FAIL', detail: t('env.stepNoDialog', { n }) };
    }
    case 'check-login':
      return { result: 'PASS', login: isLoginUrl(sess.login_url_regex, page.url()) };
    default:
      return { result: 'BLOCKED', detail: `UNKNOWN_ACTION ${s.action}` };
  }
}

/** An exception text can carry page content; only its kind is kept. */
function exceptionDetail(e: unknown): string {
  const name = e instanceof Error ? e.name : 'Error';
  return name === 'TimeoutError' ? 'STEP_TIMEOUT' : `STEP_EXCEPTION: ${name}`;
}

/** One step: pure checks, guard, run, record. Returns the outcome, or a stop result from the guard. */
async function oneStep(sess: SessionJson, run: Run, dir: string, page: Page, s: StepArgs, meta: Record<string, unknown>): Promise<{ outcome: StepOutcome } | { stop: Result }> {
  const policy = policyFor(sess.mode);
  const pre = checkStep(s, policy.actions);
  if (!pre.ok) {
    appendStep(dir, { ...meta, at: now(), result: 'BLOCKED', detail: pre.detail, path: safePath(page.url()) });
    return { outcome: { result: 'BLOCKED', detail: pre.detail } };
  }
  // The pure goto check runs before any URL is parsed, so a malformed path is a BLOCKED step and never an exception.
  if (s.action === 'goto' && s.url !== undefined) {
    const bad = policy.gotoProblem(s.url);
    if (bad) {
      appendStep(dir, { ...meta, at: now(), result: 'BLOCKED', detail: bad, path: safePath(page.url()) });
      return { outcome: { result: 'BLOCKED', detail: bad } };
    }
  }
  const g = await guard(sess, dir, page, meta);
  if (g.stop) return { stop: g.stop };
  let outcome: StepOutcome;
  try {
    outcome = await runStep(sess, run.dir, page, s);
  } catch (e) {
    outcome = { result: 'FAIL', detail: exceptionDetail(e) };
  }
  // The last step of a case is checked as well: a step that ends off the allowed origin is BLOCKED.
  if (policy.checkAfterStep && outcome.result === 'PASS' && !policy.originAllowed(sess.allowed_origins, page.url())) outcome = { result: 'BLOCKED', detail: 'URL_NOT_ALLOWED' };
  appendStep(dir, { ...meta, at: now(), result: outcome.result, detail: outcome.detail ?? '', path: safePath(page.url()), ...(outcome.status === undefined ? {} : { status: outcome.status }) });
  return { outcome };
}

const metaOf = (a: StepArgs): Record<string, unknown> => ({ case: a.case ?? '', pr: a.pr ?? '', role: a.role ?? '', item: a.item ?? '', action: a.action, selector: a.selector ?? '' });

export async function stepSession(run: Run, session: string, a: StepArgs): Promise<Result> {
  const dir = sessionDir(run, session);
  const sess = loadSession(dir);
  if (!sess) return blocked('step', reason('SESSION_MISSING', 'env.sessionMissing'));
  if (!policyFor(sess.mode).allowStep) return blocked('step', 'PROD_READONLY');
  if (guardDown(sess)) return blocked('step', 'PROD_GUARD_DOWN');
  return withPage(sess, async (page) => {
    watchDialogs(page);
    const meta = metaOf(a);
    const r = await oneStep(sess, run, dir, page, a, meta);
    if ('stop' in r) return r.stop;
    const { outcome } = r;
    if (outcome.result === 'PASS') {
      const after = await guard(sess, dir, page, meta);
      if (after.stop) return after.stop;
    }
    const detail = outcome.detail ? { detail: outcome.detail } : {};
    return out('step', outcome.result, { result: outcome.result, ...detail, ...(outcome.login === undefined ? {} : { login: outcome.login }), path: safePath(page.url()), ...(outcome.result === 'PASS' ? {} : { reasons: [outcome.detail ?? outcome.result] }) });
  });
}

interface CasesFile {
  cases?: { id?: string; pr?: string; role?: string; item?: string; steps?: StepArgs[] }[];
}

/** A person can see the window: headed, and not hidden by the test suite. */
const watched = (sess: SessionJson): boolean => sess.headed && sess.window_hidden !== true;

export async function runCases(run: Run, session: string, casesPath: string, only?: string): Promise<Result> {
  const dir = sessionDir(run, session);
  const sess = loadSession(dir);
  if (!sess) return blocked('run-cases', reason('SESSION_MISSING', 'env.sessionMissing'));
  const doc = readJson<CasesFile>(casesPath);
  if (doc === null) return blocked('run-cases', 'CASES_FILE_MISSING');
  if (only && !policyFor(sess.mode).allowOnly) return blocked('run-cases', 'PROD_READONLY');
  if (guardDown(sess)) return blocked('run-cases', 'PROD_GUARD_DOWN');
  // From here on the guard allows the main origin only; a person who must log in again opens a new session.
  if (policyFor(sess.mode).navGuard) {
    try {
      fs.writeFileSync(path.join(dir, 'case.phase'), '');
    } catch {
      return blocked('run-cases', reason('PROD_CASE_PHASE_FAILED', 'env.casePhaseFailed'));
    }
  }
  return withPage(sess, async (page) => {
    watchDialogs(page);
    // Someone watches a headed run: give the window a moment first, and pause between cases so they can follow.
    if (watched(sess)) await sleep(1500);
    const summary: { case: string; pr: string; verdict: string }[] = [];
    for (const c of doc.cases ?? []) {
      if (only && only !== c.id) continue;
      let verdict = 'PASS';
      for (const s of c.steps ?? []) {
        const meta = { case: c.id ?? '', pr: c.pr ?? '', role: c.role ?? '', item: c.item ?? '', action: s.action, selector: s.selector ?? '' };
        if (guardDown(sess)) return { ...blocked('run-cases', 'PROD_GUARD_DOWN'), cases: summary };
        const r = await oneStep(sess, run, dir, page, s, meta);
        if ('stop' in r) return { ...r.stop, action: 'run-cases', cases: summary };
        if (r.outcome.result !== 'PASS') {
          verdict = r.outcome.result === 'FAIL' ? 'FAIL' : 'BLOCKED';
          break;
        }
      }
      summary.push({ case: c.id ?? '', pr: c.pr ?? '', verdict });
      if (watched(sess)) await sleep(5000);
    }
    const bad = summary.filter((x) => x.verdict !== 'PASS').length;
    return out('run-cases', bad > 0 ? 'FAIL' : 'PASS', { cases: summary });
  });
}

export async function statusSession(run: Run, session: string): Promise<Result> {
  const sess = loadSession(sessionDir(run, session));
  if (!sess) return blocked('status', reason('SESSION_MISSING', 'env.sessionMissing'));
  if (guardDown(sess)) return blocked('status', 'PROD_GUARD_DOWN');
  try {
    return await withPage(sess, async (page, browser) =>
      out('status', 'PASS', {
        alive: true,
        path: safePath(page.url()),
        origin_allowed: policyFor(sess.mode).originAllowed(sess.allowed_origins, page.url()),
        login_page: isLoginUrl(sess.login_url_regex, page.url()),
        browser: browser.version(),
        ...(policyFor(sess.mode).navGuard ? { blocked_navigations: countBlocked(sessionDir(run, session)) } : {}),
      }),
    );
  } catch {
    return out('status', 'BLOCKED', { alive: false, reasons: [t('env.browserUnreachable')] });
  }
}

export function finishSession(run: Run, session: string): Result {
  const dir = sessionDir(run, session);
  const sess = loadSession(dir);
  if (!sess) return blocked('finish', reason('SESSION_MISSING', 'env.sessionMissing'));
  const text = fs.existsSync(stepsFile(dir)) ? fs.readFileSync(stepsFile(dir), 'utf8') : '';
  const lines = text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as StepRecord);
  const byCase = new Map<string, StepRecord[]>();
  for (const l of lines) {
    if (!l.case) continue;
    byCase.set(l.case, [...(byCase.get(l.case) ?? []), l]);
  }
  const cases = [...byCase].map(([id, steps]) => {
    const { verdict, observed } = caseVerdict(steps, sess.headed);
    return { case: id, pr: steps[0]!.pr ?? '', role: steps[0]!.role ?? '', item: steps[0]!.item ?? '', path: steps.find((s) => s.path)?.path ?? '', verdict, observed, steps: steps.length };
  });
  writeJsonAtomic(path.join(dir, 'results.json'), protectDeep({
    run_id: sess.run_id,
    session: sess.session,
    headed: sess.headed,
    mode: sess.mode,
    playwright_version: sess.playwright_version,
    browser: sess.browser,
    package_sha256: sess.package_sha256,
    started_at: sess.started_at,
    ended_at: now(),
    cases,
    ...(policyFor(sess.mode).navGuard ? { blocked_navigations: countBlocked(dir), guard_down: guardDown(sess) || (fs.existsSync(stepsFile(dir)) && fs.readFileSync(stepsFile(dir), 'utf8').includes('PROD_GUARD_DOWN')) } : {}),
  }));
  return out('finish', 'PASS', { results: `browser/${session}/results.json`, cases: cases.map((c) => ({ case: c.case, pr: c.pr, verdict: c.verdict })) });
}

export async function closeSession(run: Run, session: string): Promise<Result> {
  const dir = sessionDir(run, session);
  const sess = loadSession(dir);
  if (!sess) return blocked('close', reason('SESSION_MISSING', 'env.sessionMissing'));
  // Ending the browser is the pid check below: a CDP disconnect never closes it.
  // The pid is killed only while it still has the recorded start time; a reused pid is left alone.
  // The guard goes first, so the browser closing is not logged as a dropped guard connection.
  const guardWasDown = guardDown(sess);
  if (sess.guard_pid) killIfSameProcess(sess.guard_pid, sess.guard_start ?? '');
  const killed = killIfSameProcess(sess.browser_pid, sess.browser_start);
  if (killed) await waitGone(sess.browser_pid, 5000);
  try {
    rmProfile(dir); // login state lives only here
  } catch {
    /* reported below */
  }
  const removed = !fs.existsSync(path.join(dir, 'profile'));
  if (policyFor(sess.mode).navGuard) {
    sess.blocked_navigations = countBlocked(dir);
    sess.guard_down = guardWasDown || (fs.existsSync(stepsFile(dir)) && fs.readFileSync(stepsFile(dir), 'utf8').includes('PROD_GUARD_DOWN'));
  }
  sess.closed_at = now();
  writeJsonAtomic(path.join(dir, 'session.closed.json'), sess);
  fs.rmSync(sessionFile(dir), { force: true });
  appendEvent(run.dir, 'browser-close', { session, profile_removed: removed, process_ended: killed });
  return out('close', 'PASS', { closed: true, profile_removed: removed, ...(killed ? {} : { warning: reason('BROWSER_PID_NOT_VERIFIED', 'env.browserPidNotVerified') }) });
}
