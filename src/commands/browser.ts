import path from 'node:path';
import { browserEvidence, confirmVisible } from '../browser/evidence.js';
import { DEFAULT_LOGIN_REGEX, prodBase } from '../browser/policy.js';
import { closeSession, finishSession, openSession, runCases, statusSession, stepSession, type StepArgs } from '../browser/session.js';
import { cleanApproverName } from '../core/human.js';
import { assertNoCredentialUrl } from '../core/redact.js';
import { fail, type Args, type CommandDef, type Result } from '../core/result.js';
import { assertNotTerminal, loadRun, type Run } from '../core/run.js';
import { readJson } from '../core/store.js';
import { reason, t } from '../i18n/index.js';
import { checkProdApproval } from '../prodverify/approval.js';
import { loadRepoConfig } from '../project/profile.js';
import { optStr, reqToken } from './acquire.js';

const SUBCOMMANDS = ['open', 'step', 'run-cases', 'status', 'finish', 'close'];
const DEFAULT_SLOWMO_MS = 300;

const blockedResult = (reasons: string[]): Result => ({ command: 'browser', status: 'BLOCKED', reasons });

const originOf = (raw: string, name: string): string => {
  assertNoCredentialUrl(raw, name);
  try {
    const o = new URL(raw).origin;
    if (o !== 'null') return o;
  } catch {
    /* falls through */
  }
  return fail('INVALID_ARGUMENT', t('env.urlLike', { name }));
};

/** `--allow` wins; else the repo config's `smoke.allow_origins` plus the test environment's base URL. */
function allowedOrigins(run: Run, a: Args, smoke: { allow_origins: string[] } | undefined): string[] {
  const given = optStr(a, 'allow');
  const list = given
    ? given.split(',').map((s) => s.trim()).filter(Boolean)
    : [...(smoke?.allow_origins ?? []), run.project.environments.find((e) => e.name === run.task.environment_name)?.base_url ?? ''].filter(Boolean);
  const origins = [...new Set(list.map((x) => originOf(x, '--allow')))];
  if (origins.length === 0) fail('INVALID_ARGUMENT', t('env.allowRequired'));
  return origins;
}

function smokeConfig(run: Run): { login_url_regex: string; allow_origins: string[] } | undefined {
  try {
    return loadRepoConfig(path.join(run.dir, 'source'), run.project.preset).config.smoke;
  } catch {
    return undefined;
  }
}

function intOpt(a: Args, k: string, dflt: number): number {
  const v = optStr(a, k);
  if (v === undefined) return dflt;
  if (!/^\d{1,5}$/.test(v)) fail('INVALID_ARGUMENT', t('env.wholeMs', { key: k }));
  return parseInt(v, 10);
}

export const browserCommand: CommandDef = {
  name: 'browser',
  tier: 'system',
  options: {
    'run-id': { type: 'string' },
    session: { type: 'string' },
    url: { type: 'string' },
    allow: { type: 'string' },
    headless: { type: 'boolean' },
    slowmo: { type: 'string' },
    mode: { type: 'string' },
    'login-regex': { type: 'string' },
    'package-sha256': { type: 'string' },
    case: { type: 'string' },
    pr: { type: 'string' },
    role: { type: 'string' },
    item: { type: 'string' },
    action: { type: 'string' },
    selector: { type: 'string' },
    value: { type: 'string' },
    expect: { type: 'string' },
    sha256: { type: 'string' },
    cases: { type: 'string' },
    only: { type: 'string' },
  },
  run: async (a) => {
    const sub = a._[0] ?? '';
    if (!SUBCOMMANDS.includes(sub)) fail('INVALID_ARGUMENT', t('env.browserNeedsOne', { list: SUBCOMMANDS.join(', ') }));
    const run = loadRun(reqToken(a, 'run-id'));
    const session = reqToken(a, 'session');
    if (sub === 'open') {
      assertNotTerminal(run);
      const mode = optStr(a, 'mode') ?? 'test';
      if (mode !== 'test' && mode !== 'prod-readonly') fail('INVALID_ARGUMENT', t('deploy.pvModeInvalid', { mode }));
      const url = optStr(a, 'url');
      let prod: { origin: string; loginOrigins: string[]; base: string; loginRegex: string; binding: string; casesSha: string } | undefined;
      if (mode === 'prod-readonly') {
        // Recomputes the binding from disk and re-checks the run state before anything is created.
        const check = checkProdApproval(run, { url, requireUnexpired: true });
        if (!check.ok) return blockedResult([check.reason]);
        // plan.origin and plan.base are not in the binding; only plan.url is, so both are derived from it.
        const { base, origin } = prodBase(check.plan.url);
        const given = optStr(a, 'allow');
        if (given !== undefined && given !== origin) return blockedResult([reason('URL_NOT_ALLOWED', 'env.urlNotAllowedOpen')]);
        prod = { origin, loginOrigins: check.plan.login_origins, base, loginRegex: check.plan.login_regex, binding: check.approval.binding, casesSha: check.plan.cases_sha256 };
      }
      if (!url) fail('INVALID_ARGUMENT', t('core.argRequired', { name: 'url' }));
      assertNoCredentialUrl(url, '--url');
      const smoke = smokeConfig(run);
      const given = optStr(a, 'login-regex');
      // The confirmed plan holds the regex for production; another one is a different check than the person confirmed.
      if (prod && given !== undefined && given !== prod.loginRegex) return blockedResult([reason('PROD_CONFIRM_STALE', 'deploy.pvConfirmStale')]);
      const loginRegex = prod ? prod.loginRegex : given ?? smoke?.login_url_regex ?? DEFAULT_LOGIN_REGEX;
      try {
        new RegExp(loginRegex);
      } catch {
        fail('INVALID_ARGUMENT', t('env.loginRegexInvalid'));
      }
      return openSession(run, session, {
        url,
        mode,
        allow: prod ? [prod.origin] : allowedOrigins(run, a, smoke),
        loginRegex,
        slowMo: intOpt(a, 'slowmo', DEFAULT_SLOWMO_MS),
        headless: a.headless === true,
        packageSha: optStr(a, 'package-sha256') ?? '',
        loginOrigins: prod?.loginOrigins ?? [],
        base: prod?.base ?? '',
        ...(prod ? { approvalBinding: prod.binding, casesSha256: prod.casesSha } : {}),
      });
    }
    if (sub === 'step') {
      assertNotTerminal(run);
      const step: StepArgs = {};
      for (const k of ['case', 'pr', 'role', 'item', 'action', 'selector', 'value', 'url', 'expect', 'sha256'] as const) {
        const v = a[k];
        if (typeof v === 'string') step[k] = v;
      }
      if (!step.action) fail('INVALID_ARGUMENT', t('core.argRequired', { name: 'action' }));
      return stepSession(run, session, step);
    }
    if (sub === 'run-cases') {
      assertNotTerminal(run);
      const cases = optStr(a, 'cases');
      if (!cases) fail('INVALID_ARGUMENT', t('core.argRequired', { name: 'cases' }));
      const resolved = path.resolve(cases);
      const sess = readJson<{ mode?: string }>(path.join(run.dir, 'browser', session, 'session.json'));
      if (sess === null) return blockedResult([reason('SESSION_MISSING', 'env.sessionMissing')]);
      if (sess.mode === 'prod-readonly') {
        if (resolved !== path.resolve(run.dir, 'prod-verify', 'cases.json')) return blockedResult([reason('PROD_CASES_PATH', 'deploy.pvCasesPath')]);
        const check = checkProdApproval(run, { requireUnexpired: false });
        if (!check.ok) return blockedResult([check.reason]);
        // The session ran its login and origin check under one confirmation; a later one is not the same check.
        const held = readJson<{ approval_binding?: string; cases_sha256?: string }>(path.join(run.dir, 'browser', session, 'session.json'));
        if (held?.approval_binding !== check.approval.binding || held?.cases_sha256 !== check.plan.cases_sha256) {
          return blockedResult([reason('PROD_CONFIRM_STALE', 'deploy.pvConfirmStale')]);
        }
      }
      return runCases(run, session, resolved, optStr(a, 'only'));
    }
    if (sub === 'status') return statusSession(run, session);
    if (sub === 'finish') return finishSession(run, session);
    return closeSession(run, session);
  },
};

export const browserEvidenceCommand: CommandDef = {
  name: 'browser-evidence',
  tier: 'system',
  options: { 'run-id': { type: 'string' }, session: { type: 'string' }, package: { type: 'boolean' } },
  run: async (a) => {
    const run = loadRun(reqToken(a, 'run-id'));
    assertNotTerminal(run);
    return browserEvidence(run, reqToken(a, 'session'), a.package === true);
  },
};

export const confirmVisibleCommand: CommandDef = {
  name: 'confirm-visible',
  tier: 'general',
  options: { 'run-id': { type: 'string' }, session: { type: 'string' }, 'approved-by': { type: 'string' } },
  run: async (a) => {
    const run = loadRun(reqToken(a, 'run-id'));
    const session = reqToken(a, 'session');
    const by = optStr(a, 'approved-by');
    if (!by) fail('INVALID_ARGUMENT', t('analyze.approvedByRequired', { command: 'confirm-visible' }));
    return confirmVisible(run, session, cleanApproverName(by));
  },
};

export const browserCommands: CommandDef[] = [browserCommand, browserEvidenceCommand, confirmVisibleCommand];
