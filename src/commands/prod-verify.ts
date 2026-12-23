import fs from 'node:fs';
import path from 'node:path';
import { prodBase, prodUrlProblem } from '../browser/policy.js';
import { sha256File } from '../core/hash.js';
import { findSecrets, protectText } from '../core/redact.js';
import { fail, type CommandDef, type Result } from '../core/result.js';
import { loadRun } from '../core/run.js';
import { appendEvent } from '../core/store.js';
import { reason, t } from '../i18n/index.js';
import { autoCases, pageIndex, prodDir, prodLoginRegex, prodSettings, validateCases, type ProdCase, type ProdPlan } from '../prodverify/plan.js';
import { renderProdResult, renderProdSteps } from '../prodverify/steps-doc.js';
import { checkProdApproval } from '../prodverify/approval.js';
import { caseResults, checklistHints, prodVerdict, type ProdEvidence } from '../prodverify/evidence.js';
import { deliveryDir } from '../deploy/delivery.js';
import type { StepRecord } from '../browser/policy.js';
import { readJson } from '../core/store.js';
import { optStr, reqToken } from './acquire.js';

const VERIFIABLE = ['DEPLOYED_PENDING_VERIFY', 'WAITING_FOLLOW_UP', 'UNKNOWN'];
const now = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

const blocked = (reasons: string[]): Result => ({ command: 'prod-verify', status: 'BLOCKED', reasons });

const urlKey = (code: 'PROD_URL_INVALID' | 'PROD_URL_NOT_HTTPS') => reason(code, code === 'PROD_URL_INVALID' ? 'env.pvUrlInvalid' : 'env.pvUrlNotHttps');

function write(p: string, text: string): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text, 'utf8');
}

const rm = (p: string): void => fs.rmSync(p, { force: true });

export const prodVerifyCommand: CommandDef = {
  name: 'prod-verify',
  tier: 'general',
  options: {
    'run-id': { type: 'string' },
    url: { type: 'string' },
    'login-origin': { type: 'string', multiple: true },
    path: { type: 'string' },
  },
  run: async (a) => {
    const run = loadRun(reqToken(a, 'run-id'));
    if (!VERIFIABLE.includes(run.state.status)) {
      return blocked([reason('STATE_NOT_PROD_VERIFIABLE', 'env.pvStateNotVerifiable', { status: run.state.status })]);
    }
    const url = optStr(a, 'url');
    if (!url) fail('INVALID_ARGUMENT', t('core.argRequired', { name: 'url' }));
    const urlBad = prodUrlProblem(url);
    if (urlBad) return blocked([urlKey(urlBad)]);
    const loginOrigins: string[] = [];
    for (const raw of Array.isArray(a['login-origin']) ? a['login-origin'] : []) {
      const bad = prodUrlProblem(raw);
      if (bad) return blocked([urlKey(bad)]);
      const u = new URL(raw);
      if (u.pathname !== '/') return blocked([reason('PROD_URL_INVALID', 'env.pvLoginOriginPath')]);
      if (!loginOrigins.includes(u.origin)) loginOrigins.push(u.origin);
    }
    const { base, origin } = prodBase(url);
    const loginRegex = prodLoginRegex(run);
    try {
      new RegExp(loginRegex);
    } catch {
      fail('INVALID_ARGUMENT', t('env.loginRegexInvalid'));
    }

    const { exts, root } = prodSettings(run);
    const index = pageIndex(path.join(run.dir, 'source'), root, exts);
    let cases: ProdCase[];
    let manual: ReturnType<typeof autoCases>['manual'] = [];
    const file = optStr(a, 'path');
    if (file) {
      let raw: string;
      try {
        raw = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
      } catch {
        fail('FILE_NOT_FOUND', t('env.cannotRead', { file: path.basename(file) }));
      }
      const ids = findSecrets(raw);
      if (ids.length > 0) return blocked([t('env.secretLike', { ids: ids.join(', ') })]);
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        fail('INVALID_JSON', t('env.notValidJson', { file: path.basename(file) }));
      }
      const issues = validateCases(run, index, parsed);
      if (issues.length > 0) return blocked([reason('PROD_PLAN_INVALID', 'env.pvPlanInvalid'), ...issues.map(protectText)]);
      cases = (Array.isArray(parsed) ? parsed : (parsed as { cases: ProdCase[] }).cases) as ProdCase[];
    } else {
      ({ cases, manual } = autoCases(run, index));
    }

    const dir = prodDir(run);
    const stepsFile = path.join(dir, 'steps.md');
    const doc = protectText(
      renderProdSteps({ runId: run.task.run_id, url: base, loginOrigins, cases, manual, locale: run.task.locale ?? 'en' }),
    );
    rm(path.join(dir, 'approval.json'));
    if (cases.length === 0) {
      rm(path.join(dir, 'plan.json'));
      rm(path.join(dir, 'cases.json'));
      write(stepsFile, doc);
      appendEvent(run.dir, 'prod-verify', { cases: 0, manual: manual.length });
      return {
        command: 'prod-verify',
        status: 'NEED_USER',
        reasons: [reason('NO_READONLY_PAGES', 'env.pvNoReadonlyPages', { file: 'prod-verify/steps.md' })],
        cases: 0,
        manual: manual.length,
      };
    }
    const casesFile = path.join(dir, 'cases.json');
    write(casesFile, protectText(`${JSON.stringify({ cases }, null, 2)}\n`));
    write(stepsFile, doc);
    const plan: ProdPlan = {
      run_id: run.task.run_id,
      url,
      base,
      origin,
      login_origins: loginOrigins,
      login_regex: loginRegex,
      cases_sha256: sha256File(casesFile),
      steps_sha256: sha256File(stepsFile),
      manual,
      created_at: now(),
    };
    write(path.join(dir, 'plan.json'), `${JSON.stringify(plan, null, 2)}\n`);
    appendEvent(run.dir, 'prod-verify', { cases: cases.length, manual: manual.length });
    return {
      command: 'prod-verify',
      status: 'NEED_USER',
      needs: [t('env.pvNeeds', { file: path.join(run.dir, 'prod-verify', 'steps.md'), runId: run.task.run_id })],
      cases: cases.length,
      manual: manual.length,
    };
  },
};

interface ClosedSession {
  mode?: string;
  headed?: boolean;
  approval_binding?: string;
  cases_sha256?: string;
  login_url_regex?: string;
  blocked_navigations?: number;
  guard_down?: boolean;
}

/** Checklist ids of the delivery template; without a delivery, the two fixed ids and one smoke id per planned PR. */
function templateIds(run: ReturnType<typeof loadRun>, cases: ProdCase[]): string[] {
  const tpl = readJson<{ items?: { id?: unknown }[] }>(path.join(deliveryDir(run), 'scripts', 'verify-checklist.template.json'));
  const ids = (tpl?.items ?? []).map((i) => (typeof i.id === 'string' ? i.id : '')).filter((i) => i !== '');
  if (ids.length > 0) return ids;
  return [...new Set(cases.map((c) => `${c.pr}-smoke`)), 'version-identity', 'site-available'];
}

/** Reads steps.jsonl; a line that is not JSON is skipped. */
function readRecords(file: string): { records: StepRecord[]; guardDown: boolean; blocked: number } {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    /* no steps file */
  }
  const records: StepRecord[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      records.push(JSON.parse(line) as StepRecord);
    } catch {
      /* skip */
    }
  }
  return {
    records,
    guardDown: records.some((r) => r.detail === 'PROD_GUARD_DOWN'),
    blocked: records.filter((r) => r.detail === 'PROD_NAVIGATION_BLOCKED').length,
  };
}

const evBlocked = (why: string): Result => ({ command: 'prod-evidence', status: 'BLOCKED', reasons: [why] });

export const prodEvidenceCommand: CommandDef = {
  name: 'prod-evidence',
  tier: 'general',
  options: { 'run-id': { type: 'string' }, session: { type: 'string' } },
  run: async (a) => {
    const run = loadRun(reqToken(a, 'run-id'));
    const session = reqToken(a, 'session');
    const bdir = path.join(run.dir, 'browser', session);
    const closed = readJson<ClosedSession>(path.join(bdir, 'session.closed.json'));
    // A name that was opened again has a session.json next to the old close marker.
    if (closed === null || fs.existsSync(path.join(bdir, 'session.json'))) return evBlocked(reason('SESSION_NOT_CLOSED', 'env.pvSessionNotClosed'));
    if (closed.mode !== 'prod-readonly') return evBlocked(reason('NOT_PROD_SESSION', 'env.pvNotProdSession'));
    if (closed.headed !== true) return evBlocked(reason('PROD_HEADED_REQUIRED', 'env.pvHeadedRequired'));
    const ok = checkProdApproval(run, { requireUnexpired: false });
    if (!ok.ok) return evBlocked(ok.reason);
    // The session must have run under the confirmation that is current now.
    if (closed.approval_binding !== ok.approval.binding || closed.cases_sha256 !== ok.plan.cases_sha256) {
      return evBlocked(reason('PROD_EVIDENCE_MISMATCH', 'deploy.pvEvidenceMismatch'));
    }
    const planned = (readJson<{ cases: ProdCase[] }>(path.join(prodDir(run), 'cases.json'))?.cases ?? []) as ProdCase[];
    if (planned.length === 0) return evBlocked(reason('PROD_PLAN_MISSING', 'deploy.pvPlanMissing'));
    const { records, guardDown, blocked: seen } = readRecords(path.join(bdir, 'steps.jsonl'));
    const blocked = Math.max(seen, closed.blocked_navigations ?? 0);
    const down = closed.guard_down === true || guardDown;
    const cases = caseResults(planned, records, true);
    const evidence: ProdEvidence = {
      run_id: run.task.run_id,
      session,
      approval_binding: ok.approval.binding,
      cases_sha256: ok.plan.cases_sha256,
      result: prodVerdict(cases, blocked, down),
      cases,
      hints: checklistHints(templateIds(run, planned), cases, records, ok.plan.login_regex, planned),
      blocked_navigations: blocked,
      guard_down: down,
      created_at: now(),
    };
    const file = path.join(run.dir, 'evidence', 'prod-verify', `${session}.json`);
    write(file, protectText(`${JSON.stringify(evidence, null, 2)}\n`));
    write(path.join(prodDir(run), `result-${session}.md`), protectText(renderProdResult(evidence, run.task.locale ?? 'en')));
    appendEvent(run.dir, 'prod-evidence', { session, result: evidence.result });
    return {
      command: 'prod-evidence',
      status: 'DONE',
      result: evidence.result,
      hints: evidence.hints,
      evidence: `evidence/prod-verify/${session}.json`,
      evidence_sha256: sha256File(file),
    };
  },
};

export const prodVerifyCommands: CommandDef[] = [prodVerifyCommand, prodEvidenceCommand];
