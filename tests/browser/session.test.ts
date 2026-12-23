import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { runMain } from '../../src/cli.js';
import { browserRun, hasChromium } from '../helpers/browser.js';
import { json, tmp } from '../helpers/project.js';
import { loadRun } from '../../src/core/run.js';
import { closeSession, nodeTooOld, openSession, runCases, statusSession, stepSession, type OpenOptions } from '../../src/browser/session.js';

let home: string;
let work: string;
const saved = process.env.SHIPYARD_HOME;

beforeEach(() => {
  home = tmp('shipyard-bse-home-');
  work = tmp('shipyard-bse-work-');
  process.env.SHIPYARD_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});

const sy = async (...args: string[]) => json((await runMain(args)).stdout);

test('open --mode prod-readonly without a confirmation is BLOCKED PROD_NOT_CONFIRMED and creates no session', async () => {
  const { id, dir } = await browserRun(home, work, ['C1']);
  const r = await sy('browser', 'open', '--run-id', id, '--session', 's1', '--url', 'http://localhost:1/', '--allow', 'http://localhost:1', '--mode', 'prod-readonly');
  expect(r.status).toBe('BLOCKED');
  expect(r.reasons.join(String.fromCharCode(10))).toContain('PROD_NOT_CONFIRMED');
  expect(fs.existsSync(path.join(dir, 'browser', 's1'))).toBe(false);
});

test('open --mode with an unknown value is INVALID_ARGUMENT', async () => {
  const { id, dir } = await browserRun(home, work, ['C1']);
  const r = await sy('browser', 'open', '--run-id', id, '--session', 's2', '--url', 'http://localhost:1/', '--allow', 'http://localhost:1', '--mode', 'nope');
  expect(r.status).toBe('ERROR');
  expect(r.code).toBe('INVALID_ARGUMENT');
  expect(fs.existsSync(path.join(dir, 'browser', 's2'))).toBe(false);
});

test('open refuses a start URL outside the allowed origins; unknown subcommand and missing session are refused', async () => {
  const { id } = await browserRun(home, work, ['C1']);
  const r = await sy('browser', 'open', '--run-id', id, '--session', 's1', '--url', 'https://example.com/', '--allow', 'http://localhost:1');
  expect(r.status).toBe('BLOCKED');
  expect(r.reasons.join('\n')).toContain('URL_NOT_ALLOWED');
  expect((await sy('browser', 'dance', '--run-id', id, '--session', 's1')).code).toBe('INVALID_ARGUMENT');
  const m = await sy('browser', 'step', '--run-id', id, '--session', 's1', '--action', 'click');
  expect(m.status).toBe('BLOCKED');
  expect(m.reasons.join('\n')).toContain('SESSION_MISSING');
});

const free = (): Promise<number> =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });

let site: ChildProcess | undefined;
let port = 0;
beforeAll(async () => {
  if (!hasChromium()) return;
  port = await free();
  const serve = fileURLToPath(new URL('../fixtures/site-app/serve.js', import.meta.url));
  site = spawn(process.execPath, [serve, String(port)], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise<void>((resolve) => site!.stdout!.once('data', () => resolve()));
});
afterAll(() => {
  site?.kill();
});

test.skipIf(!hasChromium())('real browser: headless session, no page text, credential and origin refusals, results and close', async () => {
  const { id, dir } = await browserRun(home, work, ['C1']);
  const origin = `http://127.0.0.1:${port}`;
  const sdir = path.join(dir, 'browser', 's1');
  const b = (sub: string, ...more: string[]) => sy('browser', sub, '--run-id', id, '--session', 's1', ...more);
  const stepArgs = (action: string, more: string[] = []) => ['--case', 'C1', '--pr', 'PR101', '--role', 'clerk', '--item', 'q', '--action', action, ...more];
  try {
    // open on the login page stops for the person
    const open = await b('open', '--url', `${origin}/login.html`, '--allow', origin, '--headless', '--slowmo', '0');
    expect(open.status).toBe('NEED_USER');
    expect(open.headed).toBe(false);
    const sess = JSON.parse(fs.readFileSync(path.join(sdir, 'session.json'), 'utf8'));
    expect(sess).toMatchObject({ mode: 'test', headed: false, slow_mo_ms: 0 });
    expect(typeof sess.browser_pid).toBe('number');
    expect(sess.browser_start).toBeTruthy();
    expect((await b('open', '--url', `${origin}/login.html`, '--allow', origin)).reasons.join('\n')).toContain('SESSION_EXISTS');

    // typing into the password field is refused before the keystroke
    const cred = await b('step', ...stepArgs('fill', ['--selector', 'input[type=password]', '--value', 'typed-value-1']));
    expect(cred.status).toBe('BLOCKED');
    expect(cred.detail).toContain('CREDENTIAL_FIELD');
    expect((await b('step', ...stepArgs('click', ['--selector', '#go']))).status).toBe('NEED_USER');

    // the person logs in: emulate it through the debugging port
    const cdp = await chromium.connectOverCDP(`http://127.0.0.1:${sess.port}`);
    await cdp.contexts()[0]!.pages()[0]!.click('#go');
    await cdp.close();

    expect((await b('step', ...stepArgs('goto', ['--url', '/query.html']))).status).toBe('PASS');
    const otp = await b('step', ...stepArgs('fill', ['--selector', '#otp-code', '--value', '123456']));
    expect(otp.detail).toContain('CREDENTIAL_FIELD');
    // `press` types printable keys too, so the same refusal applies
    const pressed = await b('step', ...stepArgs('press', ['--selector', '#otp-code', '--value', '1']));
    expect(pressed.status).toBe('BLOCKED');
    expect(pressed.detail).toContain('CREDENTIAL_FIELD');
    const ext = await b('step', ...stepArgs('goto', ['--url', 'https://example.com/']));
    expect(ext.status).toBe('BLOCKED');
    expect(ext.detail).toContain('URL_NOT_ALLOWED');
    expect((await b('status')).alive).toBe(true);

    // test mode records the HTTP status of a goto and keeps the step PASS even for a 404
    const missing = await b('step', ...stepArgs('goto', ['--url', '/no-such-page.html']));
    expect(missing.status).toBe('PASS');
    const rec = fs.readFileSync(path.join(sdir, 'steps.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    const last = rec.filter((r) => r.action === 'goto' && r.path === '/no-such-page.html').pop();
    expect(last).toMatchObject({ result: 'PASS', status: 404 });
    expect((await b('step', ...stepArgs('goto', ['--url', '/query.html']))).status).toBe('PASS');

    const cases = path.join(work, 'cases.json');
    fs.writeFileSync(
      cases,
      JSON.stringify({
        cases: [
          {
            id: 'C2',
            pr: 'PR101',
            role: 'clerk',
            item: 'q',
            steps: [
              { action: 'goto', url: '/query.html' },
              { action: 'select', selector: '#area', value: '甲區' },
              { action: 'click', selector: '#search' },
              { action: 'expect-text', selector: '#result', expect: '3' },
              { action: 'expect-count', selector: '#grid tr', expect: '3' },
            ],
          },
        ],
      }),
    );
    const rc = await b('run-cases', '--cases', cases);
    expect(rc.status).toBe('PASS');
    expect(rc.cases).toEqual([{ case: 'C2', pr: 'PR101', verdict: 'PASS' }]);

    const fin = await b('finish');
    expect(fin.status).toBe('PASS');
    const results = JSON.parse(fs.readFileSync(path.join(sdir, 'results.json'), 'utf8'));
    expect(results).toMatchObject({ headed: false, mode: 'test', run_id: id, session: 's1' });
    const byCase = (c: string) => results.cases.find((x: { case: string }) => x.case === c);
    expect(byCase('C2').verdict).toBe('PASS');
    expect(byCase('C1').verdict).toBe('UNKNOWN'); // the refused steps leave it without a passing assertion

    // no page text and no typed values in the step history
    const steps = fs.readFileSync(path.join(sdir, 'steps.jsonl'), 'utf8');
    for (const text of ['合成', '查詢完成', 'typed-value-1', '123456']) expect(steps).not.toContain(text);
    expect(steps).toContain('CREDENTIAL_FIELD');

    const pid = sess.browser_pid as number;
    const closed = await b('close');
    expect(closed).toMatchObject({ status: 'PASS', closed: true, profile_removed: true });
    expect(fs.existsSync(path.join(sdir, 'profile'))).toBe(false);
    expect(fs.existsSync(path.join(sdir, 'session.closed.json'))).toBe(true);
    expect(() => process.kill(pid, 0)).toThrow();
  } finally {
    if (fs.existsSync(path.join(sdir, 'session.json'))) await b('close');
  }
}, 180000);

// ---- m3b2 task 3: prod-readonly behaviour -------------------------------------------------------------------------

const MARKER = 'PAGE-BODY-MARKER-9137';

interface TestSite {
  origin: string;
  close(): Promise<void>;
}

/** A tiny local site. `other` is the origin that /app/redir sends the browser to. */
async function startSite(other: () => string): Promise<TestSite> {
  const srv = http.createServer((req, res) => {
    const p = new URL(req.url ?? '/', 'http://x').pathname;
    if (p === '/app/redir') {
      res.writeHead(302, { Location: `${other()}/landing.html` });
      return res.end();
    }
    if (p === '/app/link.html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<html><body><a id="l" href="/app/redir">go</a></body></html>');
    }
    if (p === '/app/err500') {
      res.writeHead(500, { 'Content-Type': 'text/html' });
      return res.end(`<html><body>${MARKER}</body></html>`);
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<html><body><p id="m">${MARKER}</p></body></html>`);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const origin = `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`;
  return {
    origin,
    close: () =>
      new Promise<void>((r) => {
        srv.closeAllConnections();
        srv.close(() => r());
      }),
  };
}

const prodOpts = (base: string, extra: Partial<OpenOptions> = {}): OpenOptions => ({
  mode: 'prod-readonly',
  url: `${base}ok.html`,
  allow: [],
  loginRegex: '/(login|signin)\\b',
  slowMo: 0,
  headless: false,
  packageSha: '',
  loginOrigins: [],
  base,
  ...extra,
});

const readSteps = (dir: string): Record<string, unknown>[] => {
  const f = path.join(dir, 'steps.jsonl');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [];
};

/** A session.json for a prod session, with no browser behind it. */
function fakeProdSession(runDir: string, session: string): string {
  const dir = path.join(runDir, 'browser', session);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'session.json'),
    JSON.stringify({
      run_id: path.basename(runDir), session, mode: 'prod-readonly', browser_pid: 0, browser_start: '', port: 1,
      allowed_origins: ['http://127.0.0.1:1'], login_url_regex: '/login', slow_mo_ms: 0, headed: true,
      playwright_version: 'x', browser: 'x', package_sha256: '', started_at: '2026-01-01T00:00:00Z',
      login_origins: [], base_url: 'http://127.0.0.1:1/app/', blocked_navigations: 0,
    }),
  );
  return dir;
}

test('prod open headless is BLOCKED PROD_HEADED_REQUIRED and starts no browser', async () => {
  const { id, dir } = await browserRun(home, work, ['C1']);
  const r = await openSession(loadRun(id), 'p1', prodOpts('http://127.0.0.1:1/app/', { headless: true }));
  expect(r.status).toBe('BLOCKED');
  expect(JSON.stringify(r)).toContain('PROD_HEADED_REQUIRED');
  expect(fs.existsSync(path.join(dir, 'browser', 'p1'))).toBe(false);
});

test('a second open prod session of the same run is BLOCKED PROD_SESSION_OPEN; a test session does not count', async () => {
  const { id, dir } = await browserRun(home, work, ['C1']);
  const sdir = fakeProdSession(dir, 'first');
  const r = await openSession(loadRun(id), 'second', prodOpts('http://127.0.0.1:1/app/'));
  expect(r.status).toBe('BLOCKED');
  expect(JSON.stringify(r)).toContain('PROD_SESSION_OPEN');
  expect(fs.existsSync(path.join(dir, 'browser', 'second'))).toBe(false);
  const sj = JSON.parse(fs.readFileSync(path.join(sdir, 'session.json'), 'utf8'));
  fs.writeFileSync(path.join(sdir, 'session.json'), JSON.stringify({ ...sj, mode: 'test' }));
  const again = await openSession(loadRun(id), 'second', prodOpts('http://127.0.0.1:1/app/', { headless: true }));
  expect(JSON.stringify(again)).toContain('PROD_HEADED_REQUIRED'); // got past the session check
});

test.skipIf(!hasChromium())('after close of the first prod session a new one opens', async () => {
  const site = await startSite(() => 'http://127.0.0.1:1');
  const { id } = await browserRun(home, work, ['C1']);
  const base = `${site.origin}/app/`;
  try {
    expect((await openSession(loadRun(id), 'a', prodOpts(base))).status).toBe('PASS');
    expect(JSON.stringify(await openSession(loadRun(id), 'b', prodOpts(base)))).toContain('PROD_SESSION_OPEN');
    expect((await closeSession(loadRun(id), 'a')).status).toBe('PASS');
    expect((await openSession(loadRun(id), 'b', prodOpts(base))).status).toBe('PASS');
    await closeSession(loadRun(id), 'b');
  } finally {
    await site.close();
  }
}, 120000);

test('prod step and run-cases --only are BLOCKED PROD_READONLY', async () => {
  const { id, dir } = await browserRun(home, work, ['C1']);
  fakeProdSession(dir, 'p1');
  const run = loadRun(id);
  const st = await stepSession(run, 'p1', { action: 'click', selector: '#x' });
  expect(st.status).toBe('BLOCKED');
  expect(JSON.stringify(st)).toContain('PROD_READONLY');
  const cases = path.join(work, 'cases-ro.json');
  fs.writeFileSync(cases, JSON.stringify({ cases: [{ id: 'C1', steps: [{ action: 'goto', url: 'a.html' }] }] }));
  const rc = await runCases(run, 'p1', cases, 'C1');
  expect(rc.status).toBe('BLOCKED');
  expect(JSON.stringify(rc)).toContain('PROD_READONLY');
});

test.skipIf(!hasChromium())('test mode: a 500 goto records the status and the verdict stays PASS', async () => {
  const site = await startSite(() => 'http://127.0.0.1:1');
  const { id, dir } = await browserRun(home, work, ['C1']);
  const run = loadRun(id);
  try {
    const o: OpenOptions = { url: `${site.origin}/app/ok.html`, allow: [site.origin], loginRegex: '/login', slowMo: 0, headless: true, packageSha: '', loginOrigins: [], base: '' };
    expect((await openSession(run, 't1', o)).status).toBe('PASS');
    const cases = path.join(work, 'cases-500.json');
    fs.writeFileSync(cases, JSON.stringify({ cases: [{ id: 'C5', steps: [{ action: 'goto', url: '/app/err500' }, { action: 'expect-path', expect: 'err500' }] }] }));
    const rc = await runCases(run, 't1', cases);
    expect(rc.status).toBe('PASS');
    const rec = readSteps(path.join(dir, 'browser', 't1')).find((r) => r.action === 'goto');
    expect(rec).toMatchObject({ result: 'PASS', status: 500 });
  } finally {
    await closeSession(run, 't1');
    await site.close();
  }
}, 120000);

const blockedLines = (sdir: string): Record<string, unknown>[] => readSteps(sdir).filter((r) => r.detail === 'PROD_NAVIGATION_BLOCKED');
const waitFor = async (cond: () => boolean, ms = 12000): Promise<void> => {
  for (let i = 0; i < ms / 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 100));
};

test.skipIf(!hasChromium())('prod session: invalid goto, HTTP 500 FAIL, redirect to an unlisted origin blocked, no page text logged', async () => {
  let b: TestSite | undefined;
  const a = await startSite(() => b!.origin);
  b = await startSite(() => a.origin);
  const { id, dir } = await browserRun(home, work, ['C1']);
  const run = loadRun(id);
  const sdir = path.join(dir, 'browser', 'p1');
  const base = `${a.origin}/app/`;
  try {
    expect((await openSession(run, 'p1', prodOpts(base))).status).toBe('PASS');
    const sess = JSON.parse(fs.readFileSync(path.join(sdir, 'session.json'), 'utf8'));
    expect(sess).toMatchObject({ mode: 'prod-readonly', login_origins: [], base_url: base, headed: true });
    expect(typeof sess.guard_pid).toBe('number');
    expect(sess.guard_pid).toBeGreaterThan(0);

    const cases = path.join(work, 'cases-prod.json');
    fs.writeFileSync(
      cases,
      JSON.stringify({
        cases: [
          { id: 'G1', steps: [{ action: 'goto', url: '../x' }] },
          { id: 'G2', steps: [{ action: 'goto', url: 'err500' }] },
          { id: 'G3', steps: [{ action: 'goto', url: 'ok.html' }, { action: 'goto', url: 'redir' }] },
        ],
      }),
    );
    const rc = await runCases(run, 'p1', cases);
    expect(rc.status).toBe('FAIL');
    const recs = readSteps(sdir);
    expect(recs.find((r) => r.case === 'G1')).toMatchObject({ result: 'BLOCKED', detail: 'PROD_GOTO_INVALID' });
    expect(recs.find((r) => r.case === 'G2')).toMatchObject({ result: 'FAIL', detail: 'HTTP_STATUS 500', status: 500 });
    expect(blockedLines(sdir)[0]).toMatchObject({ result: 'BLOCKED', origin: b.origin });
    const status = await statusSession(run, 'p1');
    expect(status.origin_allowed).toBe(true);
    expect(status.path).toBe('/app/ok.html');
    expect(status.blocked_navigations).toBeGreaterThan(0);
    expect(fs.readFileSync(path.join(sdir, 'steps.jsonl'), 'utf8')).not.toContain(MARKER);
  } finally {
    await closeSession(run, 'p1');
    await a.close();
    await b.close();
  }
}, 180000);

test.skipIf(!hasChromium())('prod session: the guard covers the time between commands (manual navigation, a 302 link, popups)', async () => {
  let b: TestSite | undefined;
  const a = await startSite(() => b!.origin);
  b = await startSite(() => a.origin);
  const { id, dir } = await browserRun(home, work, ['C1']);
  const run = loadRun(id);
  const sdir = path.join(dir, 'browser', 'p1');
  try {
    expect((await openSession(run, 'p1', prodOpts(`${a.origin}/app/`))).status).toBe('PASS');
    const sess = JSON.parse(fs.readFileSync(path.join(sdir, 'session.json'), 'utf8'));
    // no Shipyard command is running; the "person" drives the window
    const cdp = await chromium.connectOverCDP(`http://127.0.0.1:${sess.port}`);
    try {
      const ctx = cdp.contexts()[0]!;
      const page = ctx.pages()[0]!;

      let n = blockedLines(sdir).length;
      await page.goto(`${b.origin}/landing.html`).catch(() => undefined);
      expect(page.url().startsWith(a.origin)).toBe(true);
      expect(blockedLines(sdir).length).toBe(n + 1);
      expect(blockedLines(sdir).at(-1)).toMatchObject({ origin: b.origin });

      // click a link whose target answers 302 to the unlisted origin
      await page.goto(`${a.origin}/app/link.html`);
      n = blockedLines(sdir).length;
      await page.click('#l').catch(() => undefined);
      await waitFor(() => blockedLines(sdir).length > n);
      expect(blockedLines(sdir).length).toBe(n + 1);
      expect(blockedLines(sdir).at(-1)).toMatchObject({ origin: b.origin });
      expect(page.url().startsWith(a.origin)).toBe(true);

      // popups: an unlisted one, then a blank one; three rounds each time to show it is stable
      for (let round = 0; round < 3; round++) {
        n = blockedLines(sdir).length;
        await page.evaluate((u) => { window.open(u); }, `${b.origin}/landing.html`);
        await waitFor(() => ctx.pages().length === 1 && blockedLines(sdir).length > n);
        expect(ctx.pages().length).toBe(1);
        expect(blockedLines(sdir).length).toBe(n + 1);
        expect(blockedLines(sdir).at(-1)).toMatchObject({ origin: b.origin });
      }
      n = blockedLines(sdir).length;
      await page.evaluate(() => { window.open('about:blank'); });
      await waitFor(() => ctx.pages().length === 1 && blockedLines(sdir).length > n);
      expect(ctx.pages().length).toBe(1);
      expect(blockedLines(sdir).at(-1)).toMatchObject({ origin: 'about:blank' });
    } finally {
      await cdp.close();
    }
    expect(fs.readFileSync(path.join(sdir, 'steps.jsonl'), 'utf8')).not.toContain(MARKER);
    const closed = await closeSession(run, 'p1');
    expect(closed.status).toBe('PASS');
    const done = JSON.parse(fs.readFileSync(path.join(sdir, 'session.closed.json'), 'utf8'));
    expect(done.blocked_navigations).toBe(blockedLines(sdir).length);
    expect(done.guard_down).toBe(false);
    expect(readSteps(sdir).some((r) => r.detail === 'PROD_GUARD_DOWN')).toBe(false);
    expect(() => process.kill(sess.guard_pid, 0)).toThrow();
  } finally {
    if (fs.existsSync(path.join(sdir, 'session.json'))) await closeSession(run, 'p1');
    await a.close();
    await b.close();
  }
}, 180000);

test.skipIf(!hasChromium())('prod session: login origin is allowed on the way in; case steps, check-login and the last step never leave the main origin; a dead guard stops every command', async () => {
  let b: TestSite | undefined;
  const a = await startSite(() => b!.origin);
  b = await startSite(() => a.origin);
  const { id, dir } = await browserRun(home, work, ['C1']);
  const run = loadRun(id);
  const sdir = path.join(dir, 'browser', 'p1');
  const writeCases = (name: string, steps: object[]): string => {
    const f = path.join(work, name);
    fs.writeFileSync(f, JSON.stringify({ cases: [{ id: 'L1', steps }] }));
    return f;
  };
  try {
    // before run-cases the guard is in the login phase: open lands on the login origin through the redirect
    // (B3: once run-cases starts the same hop is blocked by the guard, see the B3 test)
    await openSession(run, 'p1', prodOpts(`${a.origin}/app/`, { url: `${a.origin}/app/redir`, loginOrigins: [b.origin] }));
    expect(blockedLines(sdir).length).toBe(0); // the hop itself was allowed (login phase)
    expect((await statusSession(run, 'p1')).path).toBe('/landing.html');

    // a case step while the page sits on the login origin is blocked and does not navigate away
    const rc2 = await runCases(run, 'p1', writeCases('c2.json', [{ action: 'expect-path', expect: 'landing' }]));
    expect(rc2.status).toBe('BLOCKED');
    expect(JSON.stringify(rc2)).toContain('URL_NOT_ALLOWED');
    const rc3 = await runCases(run, 'p1', writeCases('c3.json', [{ action: 'check-login' }]));
    expect(rc3.status).toBe('BLOCKED');
    expect(JSON.stringify(rc3)).toContain('URL_NOT_ALLOWED');
    const st = await statusSession(run, 'p1');
    expect(st.path).toBe('/landing.html');
    expect(st.origin_allowed).toBe(false);

    // kill the guard: every command stops
    const sess = JSON.parse(fs.readFileSync(path.join(sdir, 'session.json'), 'utf8'));
    process.kill(sess.guard_pid);
    await waitFor(() => { try { process.kill(sess.guard_pid, 0); return false; } catch { return true; } }, 8000);
    const rc4 = await runCases(run, 'p1', writeCases('c4.json', [{ action: 'goto', url: 'ok.html' }]));
    expect(rc4.status).toBe('BLOCKED');
    expect(JSON.stringify(rc4)).toContain('PROD_GUARD_DOWN');
    expect((await statusSession(run, 'p1')).status).toBe('BLOCKED');
    expect(fs.readFileSync(path.join(sdir, 'steps.jsonl'), 'utf8')).not.toContain(MARKER);
    await closeSession(run, 'p1');
    const done = JSON.parse(fs.readFileSync(path.join(sdir, 'session.closed.json'), 'utf8'));
    expect(done.guard_down).toBe(true);
  } finally {
    if (fs.existsSync(path.join(sdir, 'session.json'))) await closeSession(run, 'p1');
    await a.close();
    await b.close();
  }
}, 180000);

test('nodeTooOld: Node below 20.10.0 is too old for the guard', () => {
  for (const v of ['20.9.0', '20.0.0', '18.19.0', '19.9.9']) expect(nodeTooOld(v)).toBe(true);
  for (const v of ['20.10.0', '20.18.0', '21.0.0', '22.1.3']) expect(nodeTooOld(v)).toBe(false);
});

test.skipIf(!hasChromium())('prod open that fails after the guard is ready leaves no stale state; a retry with the same name works', async () => {
  const dead = await free();
  const site = await startSite(() => 'http://127.0.0.1:1');
  const { id, dir } = await browserRun(home, work, ['C1']);
  const run = loadRun(id);
  const sdir = path.join(dir, 'browser', 'p1');
  try {
    const bad = await openSession(run, 'p1', prodOpts(`http://127.0.0.1:${dead}/app/`));
    expect(bad.status).toBe('BLOCKED');
    expect(JSON.stringify(bad)).not.toContain('PROD_GUARD_DOWN');
    expect(fs.existsSync(path.join(sdir, 'guard.ready'))).toBe(false);
    expect(fs.existsSync(path.join(sdir, 'steps.jsonl'))).toBe(false);
    // plant the stale marker a crashed attempt could leave: the retry must still wait for its own guard
    fs.writeFileSync(path.join(sdir, 'guard.ready'), '');
    fs.writeFileSync(path.join(sdir, 'steps.jsonl'), `${JSON.stringify({ result: 'BLOCKED', detail: 'PROD_GUARD_DOWN' })}\n`);
    const ok = await openSession(run, 'p1', prodOpts(`${site.origin}/app/`));
    expect(ok.status).toBe('PASS');
    const sess = JSON.parse(fs.readFileSync(path.join(sdir, 'session.json'), 'utf8'));
    expect(() => process.kill(sess.guard_pid, 0)).not.toThrow();
    await closeSession(run, 'p1');
    const done = JSON.parse(fs.readFileSync(path.join(sdir, 'session.closed.json'), 'utf8'));
    expect(done.guard_down).toBe(false);
    expect(done.blocked_navigations).toBe(0);
  } finally {
    if (fs.existsSync(path.join(sdir, 'session.json'))) await closeSession(run, 'p1');
    await site.close();
  }
}, 180000);

test.skipIf(!hasChromium())('prod popup to a listed login origin stays open; an unlisted one is closed', async () => {
  let b: TestSite | undefined;
  const a = await startSite(() => b!.origin);
  b = await startSite(() => a.origin);
  const c = await startSite(() => a.origin);
  const { id, dir } = await browserRun(home, work, ['C1']);
  const run = loadRun(id);
  const sdir = path.join(dir, 'browser', 'p1');
  try {
    expect((await openSession(run, 'p1', prodOpts(`${a.origin}/app/`, { loginOrigins: [b.origin] }))).status).toBe('PASS');
    const sess = JSON.parse(fs.readFileSync(path.join(sdir, 'session.json'), 'utf8'));
    const cdp = await chromium.connectOverCDP(`http://127.0.0.1:${sess.port}`);
    try {
      const ctx = cdp.contexts()[0]!;
      const page = ctx.pages()[0]!;
      await page.evaluate((u) => { window.open(u); }, `${b.origin}/landing.html`);
      await new Promise((r) => setTimeout(r, 4500)); // longer than the guard's popup wait
      expect(ctx.pages().length).toBe(2);
      expect(blockedLines(sdir).length).toBe(0);
      await ctx.pages()[1]!.close();
      const n = blockedLines(sdir).length;
      await page.evaluate((u) => { window.open(u); }, `${c.origin}/landing.html`);
      await waitFor(() => ctx.pages().length === 1 && blockedLines(sdir).length > n);
      expect(ctx.pages().length).toBe(1);
      expect(blockedLines(sdir).at(-1)).toMatchObject({ origin: c.origin });
    } finally {
      await cdp.close();
    }
  } finally {
    await closeSession(run, 'p1');
    await a.close();
    await b.close();
    await c.close();
  }
}, 180000);

test.skipIf(!hasChromium())('B3 prod session: once run-cases starts, the guard blocks a hop to a listed login origin at once', async () => {
  let b: TestSite | undefined;
  const a = await startSite(() => b!.origin);
  b = await startSite(() => a.origin);
  const { id, dir } = await browserRun(home, work, ['C1']);
  const run = loadRun(id);
  const sdir = path.join(dir, 'browser', 'p1');
  try {
    expect((await openSession(run, 'p1', prodOpts(`${a.origin}/app/`, { loginOrigins: [b.origin] }))).status).toBe('PASS');
    const cases = path.join(work, 'cases-b3.json');
    fs.writeFileSync(cases, JSON.stringify({ cases: [{ id: 'H1', steps: [{ action: 'goto', url: 'ok.html' }, { action: 'goto', url: 'redir' }] }] }));
    const rc = await runCases(run, 'p1', cases);
    expect(rc.status).not.toBe('PASS');
    expect(blockedLines(sdir)[0]).toMatchObject({ result: 'BLOCKED', origin: b.origin });
    const st = await statusSession(run, 'p1');
    expect(st.path).toBe('/app/ok.html');
    expect(st.origin_allowed).toBe(true);
    expect(fs.readFileSync(path.join(sdir, 'steps.jsonl'), 'utf8')).not.toContain(MARKER);
  } finally {
    if (fs.existsSync(path.join(sdir, 'session.json'))) await closeSession(run, 'p1');
    await a.close();
    await b.close();
  }
}, 180000);

test.skipIf(!hasChromium())('a window hidden only by the test suite is recorded and run-cases does not pause for it', async () => {
  const { id, dir } = await browserRun(home, work, ['C1']);
  const origin = `http://127.0.0.1:${port}`;
  const sdir = path.join(dir, 'browser', 'h1');
  const b = (sub: string, ...more: string[]) => sy('browser', sub, '--run-id', id, '--session', 'h1', ...more);
  try {
    await b('open', '--url', `${origin}/login.html`, '--allow', origin, '--slowmo', '0');
    const sess = JSON.parse(fs.readFileSync(path.join(sdir, 'session.json'), 'utf8'));
    expect(sess).toMatchObject({ headed: true, window_hidden: true });
    // the person logs in: emulate it through the debugging port
    const cdp = await chromium.connectOverCDP(`http://127.0.0.1:${sess.port}`);
    await cdp.contexts()[0]!.pages()[0]!.click('#go');
    await cdp.close();
    const cases = path.join(work, 'cases-hidden.json');
    const one = (cid: string) => ({ id: cid, steps: [{ action: 'goto', url: '/query.html' }, { action: 'expect-visible', selector: '#search' }] });
    fs.writeFileSync(cases, JSON.stringify({ cases: [one('C1'), one('C2')] }));
    const started = Date.now();
    const rc = await b('run-cases', '--cases', cases);
    expect(rc, JSON.stringify(rc)).toMatchObject({ status: 'PASS' });
    expect(Date.now() - started).toBeLessThan(3000);
  } finally {
    if (fs.existsSync(path.join(sdir, 'session.json'))) await b('close');
  }
}, 60000);

test.skipIf(!hasChromium())('a headless session records window_hidden false', async () => {
  const { id, dir } = await browserRun(home, work, ['C1']);
  const origin = `http://127.0.0.1:${port}`;
  const sdir = path.join(dir, 'browser', 'h2');
  const b = (sub: string, ...more: string[]) => sy('browser', sub, '--run-id', id, '--session', 'h2', ...more);
  try {
    await b('open', '--url', `${origin}/login.html`, '--allow', origin, '--headless', '--slowmo', '0');
    expect(JSON.parse(fs.readFileSync(path.join(sdir, 'session.json'), 'utf8'))).toMatchObject({ headed: false, window_hidden: false });
  } finally {
    if (fs.existsSync(path.join(sdir, 'session.json'))) await b('close');
  }
}, 60000);

test.skipIf(!hasChromium())('prod run-cases that cannot write case.phase is BLOCKED PROD_CASE_PHASE_FAILED and runs no step', async () => {
  const a = await startSite(() => a.origin);
  const { id, dir } = await browserRun(home, work, ['C1']);
  const run = loadRun(id);
  const sdir = path.join(dir, 'browser', 'p1');
  try {
    expect((await openSession(run, 'p1', prodOpts(`${a.origin}/app/`))).status).toBe('PASS');
    fs.mkdirSync(path.join(sdir, 'case.phase'));
    const before = readSteps(sdir).length;
    const cases = path.join(work, 'cases-phase.json');
    fs.writeFileSync(cases, JSON.stringify({ cases: [{ id: 'P1', steps: [{ action: 'goto', url: 'ok.html' }] }] }));
    const rc = await runCases(run, 'p1', cases);
    expect(rc.status).toBe('BLOCKED');
    expect(JSON.stringify(rc)).toContain('PROD_CASE_PHASE_FAILED');
    expect(readSteps(sdir).length).toBe(before);
  } finally {
    fs.rmSync(path.join(sdir, 'case.phase'), { recursive: true, force: true });
    if (fs.existsSync(path.join(sdir, 'session.json'))) await closeSession(run, 'p1');
    await a.close();
  }
}, 120000);
