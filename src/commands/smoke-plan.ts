import fs from 'node:fs';
import path from 'node:path';
import { parseDeploymentSection } from '../analyze/pr-fields.js';
import { confirmationValid, recordConfirmation } from '../core/gates.js';
import { sha256File } from '../core/hash.js';
import { cleanApproverName } from '../core/human.js';
import { findSecrets, protectText } from '../core/redact.js';
import { fail, type CommandDef } from '../core/result.js';
import { assertNotTerminal, loadRun, type Run } from '../core/run.js';
import { appendEvent, readJson } from '../core/store.js';
import { t, reason } from '../i18n/index.js';
import { loadRepoConfig, PrFieldsConfig } from '../project/profile.js';
import { publishProjectDoc, renderSmokeSteps, writesData, type AcceptanceRow, type SmokeCaseRow } from '../run/render.js';
import { analysisConfirmed } from './analyze.js';
import { optStr, reqToken } from './acquire.js';
import type { PrDetailsFile } from './pr-details.js';

const CASES_FILE = 'testing/smoke-cases.json';
const STEPS_DOC = 'delivery/02_smoke-steps.md';
const TEST_PLAN_FILES = [CASES_FILE, STEPS_DOC];
const UPLOAD_DIR = 'upload';
const ACTIONS = ['goto', 'click', 'select', 'fill', 'press', 'upload', 'expect-visible', 'expect-hidden', 'expect-text', 'expect-count', 'expect-path', 'expect-dialog', 'check-login'];
const UPLOAD_EXTENSIONS = ['.xlsx', '.xls', '.csv', '.txt', '.pdf', '.png', '.jpg', '.jpeg', '.docx'];
const MAX_UPLOAD_BYTES = 10485760;

const now = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The first problem with an upload file name (REF2 7.6), or null. Files are only read from `<run>/testing/upload`. */
function uploadProblem(runDir: string, name: string): string | null {
  if (name === '' || /[\\/:*?"<>|\u0000-\u001f]/.test(name) || name.includes('..')) return t('env.upBareName', { name });
  const ext = path.extname(name).toLowerCase();
  if (!UPLOAD_EXTENSIONS.includes(ext)) return t('env.upExtension', { name, ext, allowed: UPLOAD_EXTENSIONS.join(' ') });
  const dir = path.join(runDir, 'testing', UPLOAD_DIR);
  const dirStat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink()) return t('env.upDirMissing');
  const file = path.join(dir, name);
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st?.isSymbolicLink()) return t('env.upLink', { name });
  if (!st || st.isDirectory()) return t('env.upNotFound', { name });
  if (st.size < 1 || st.size > MAX_UPLOAD_BYTES) return t('env.upSize', { name, size: st.size, max: MAX_UPLOAD_BYTES });
  if (ext === '.csv' || ext === '.txt') {
    const ids = findSecrets(fs.readFileSync(file!, 'utf8'));
    if (ids.length > 0) return t('env.upSecret', { name, ids: ids.join(', ') });
  }
  return null;
}

/** Structural validation of the cases (REF2 7.3). Issue text never carries step values. */
function validate(cases: unknown, scopePrs: string[], runDir: string): string[] {
  const issues: string[] = [];
  if (!Array.isArray(cases) || cases.length === 0) return [t('env.valNoCases')];
  const seen = new Set<string>();
  const covered = new Set<string>();
  for (const c of cases) {
    const id = isObj(c) ? str(c.id) : '';
    if (!isObj(c) || id === '') {
      issues.push(t('env.valNoId'));
      continue;
    }
    if (seen.has(id)) issues.push(t('env.valTwice', { id }));
    seen.add(id);
    const pr = str(c.pr);
    if (!scopePrs.includes(pr)) issues.push(t('env.valNotInScope', { id, pr: pr === '' ? t('env.valNoPr') : pr }));
    else covered.add(pr);
    if (str(c.role).trim() === '') issues.push(t('env.valRoleEmpty', { id }));
    if (str(c.item).trim() === '') issues.push(t('env.valItemEmpty', { id }));
    const rawSteps = Array.isArray(c.steps) ? c.steps : [];
    if (rawSteps.some((s) => !isObj(s))) issues.push(t('env.valStepNotObject', { id }));
    const steps = rawSteps.filter(isObj);
    const unknown = [...new Set(steps.map((s) => str(s.action)).filter((a) => !ACTIONS.includes(a)))];
    if (unknown.length > 0) issues.push(t('env.valUnknownAction', { id, actions: unknown.join(',') }));
    for (const s of steps.filter((x) => x.action === 'upload')) {
      if (str(s.selector) === '') issues.push(t('env.valUploadNoSelector', { id }));
      const problem = uploadProblem(runDir, str(s.value));
      if (problem) issues.push(t('env.valUpload', { id, problem }));
    }
    for (const s of steps.filter((x) => x.action === 'expect-dialog')) {
      if (str(s.expect) === '') issues.push(t('env.valDialogNeedsText', { id }));
    }
    if (!steps.some((s) => str(s.action).startsWith('expect-'))) issues.push(t('env.valNoExpect', { id }));
  }
  for (const p of scopePrs) if (!covered.has(p)) issues.push(t('env.valNoCase', { pr: p }));
  return issues;
}

/** Table rows of the acceptance field of a PR description: role, page, action, expected, writes. */
function acceptanceRows(body: string, cfg: PrFieldsConfig): AcceptanceRow[] {
  const field = parseDeploymentSection(body, cfg).fields.acceptance ?? '';
  const rows: AcceptanceRow[] = [];
  for (const line of field.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('|')) continue;
    const c = t.replace(/^\|/, '').replace(/\|$/, '').split('|').map((x) => x.trim());
    if (c.length < 5 || /^(role|角色)$/i.test(c[0]!)) continue;
    rows.push({ role: c[0]!, page: c[1]!, action: c[2]!, expected: c[3]!, writes: c[4]! });
  }
  return rows;
}

const writeText = (p: string, text: string): void => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text, 'utf8');
};
const runPath = (run: Run, rel: string): string => path.join(run.dir, ...rel.split('/'));

/** The test plan confirmation is valid only for the exact cases file, steps doc and run fingerprint it was given for. */
export function testPlanConfirmed(run: Run): boolean {
  return confirmationValid(run, 'test-plan', TEST_PLAN_FILES) !== null;
}

/** The saved test plan confirmation (with its `case_ids`) while it still matches the files and the run fingerprint, else null. */
export function confirmedTestPlan(run: Run): { case_ids?: string[] } | null {
  return confirmationValid(run, 'test-plan', TEST_PLAN_FILES) as { case_ids?: string[] } | null;
}

export type Acceptance = { pr: string; rows: AcceptanceRow[] }[];

/** The acceptance rows of every scope PR, read once; the doc and the manual-item count both use this. */
export function acceptanceFor(run: Run, cfg: PrFieldsConfig): Acceptance {
  const details = readJson<PrDetailsFile>(path.join(run.dir, 'scope', 'pr-details.json'));
  return (run.task.testing_scope?.prs ?? []).map(String).flatMap((pr) => {
    const row = details?.prs.find((d) => d.pr === pr);
    const rows = row ? acceptanceRows(row.body, cfg) : [];
    return rows.length > 0 ? [{ pr, rows }] : [];
  });
}

function renderDoc(run: Run, cases: SmokeCaseRow[], noSite: boolean, acceptance: Acceptance, humanActions: string[]): string {
  const task = run.task;
  return renderSmokeSteps({
    runId: task.run_id,
    environment: task.environment_name,
    baseline: task.baseline_sha ?? '',
    target: task.target_sha ?? '',
    prs: (task.testing_scope?.prs ?? []).map(String),
    unmappedCommits: task.testing_scope?.unmapped_commits ?? 0,
    cases,
    acceptance,
    humanActions,
    noSite,
    // The run's locale, never the process locale: the confirmed plan is hashed, so confirm and judge must see the same bytes.
    locale: task.locale ?? 'en',
  });
}

export const smokePlanCommand: CommandDef = {
  name: 'smoke-plan',
  tier: 'system',
  options: { 'run-id': { type: 'string' }, path: { type: 'string' } },
  run: async (a) => {
    const run = loadRun(reqToken(a, 'run-id'));
    assertNotTerminal(run);
    const file = optStr(a, 'path');
    const { config } = loadRepoConfig(path.join(run.dir, 'source'), run.project.preset);
    const site = Boolean(config.commands.start_site);
    if (site && !file) fail('INVALID_ARGUMENT', t('core.argRequired', { name: 'path' }));
    if (!analysisConfirmed(run)) {
      return {
        command: 'smoke-plan',
        status: 'NEED_USER',
        reasons: [reason('ANALYSIS_NOT_CONFIRMED', 'env.analysisNotConfirmed')],
      };
    }
    const cfg = config.pr_fields ?? PrFieldsConfig.parse({});
    const humanActions = readJson<{ human_actions?: string[] }>(path.join(run.dir, 'scope', 'change-analysis.json'))?.human_actions ?? [];
    const acceptance = acceptanceFor(run, cfg);
    const manual = acceptance.reduce((n, a) => n + a.rows.filter(writesData).length, 0) + humanActions.length;

    // Without a site start command there is no browser smoke: an empty plan is written so the confirmation still binds a file.
    if (!site) {
      writeText(runPath(run, CASES_FILE), `${JSON.stringify({ cases: [] }, null, 2)}\n`);
      writeText(runPath(run, STEPS_DOC), protectText(renderDoc(run, [], true, acceptance, humanActions)));
      publishProjectDoc(run, STEPS_DOC);
      appendEvent(run.dir, 'smoke-plan', { cases: 0, no_site: true });
      return {
        command: 'smoke-plan',
        status: 'DONE',
        note: reason('NO_SITE', 'env.noSiteNote'),
        cases: 0,
        manual_items: manual,
        steps_doc: STEPS_DOC,
        cases_file: CASES_FILE,
        next: t('env.nextNoSite', { runId: run.task.run_id }),
      };
    }

    let raw: string;
    try {
      raw = fs.readFileSync(file!, 'utf8').replace(/^﻿/, '');
    } catch {
      fail('FILE_NOT_FOUND', t('env.cannotRead', { file: path.basename(file!) }));
    }
    const ids = findSecrets(raw);
    if (ids.length > 0) {
      return { command: 'smoke-plan', status: 'BLOCKED', reasons: [t('env.secretLike', { ids: ids.join(', ') })] };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      fail('INVALID_JSON', t('env.notValidJson', { file: path.basename(file!) }));
    }
    const cases = isObj(parsed) ? parsed.cases : undefined;
    const scopePrs = (run.task.testing_scope?.prs ?? []).map(String);
    const issues = validate(cases, scopePrs, run.dir);
    if (issues.length > 0) {
      return { command: 'smoke-plan', status: 'BLOCKED', reasons: ['SMOKE_PLAN_INVALID', ...issues.map(protectText)] };
    }

    // Upload steps carry the sha256 of their file, so a changed file invalidates the confirmed plan.
    const list = cases as SmokeCaseRow[];
    let hasUpload = false;
    for (const c of list) {
      for (const s of c.steps.filter((x) => x.action === 'upload')) {
        (s as { sha256?: string }).sha256 = sha256File(path.join(run.dir, 'testing', UPLOAD_DIR, str(s.value)));
        hasUpload = true;
      }
    }
    writeText(runPath(run, CASES_FILE), hasUpload ? `${JSON.stringify(parsed, null, 2)}\n` : raw);
    writeText(runPath(run, STEPS_DOC), protectText(renderDoc(run, list, false, acceptance, humanActions)));
    publishProjectDoc(run, STEPS_DOC);

    appendEvent(run.dir, 'smoke-plan', { cases: list.length, manual_items: manual });
    return {
      command: 'smoke-plan',
      status: 'PASS',
      cases: list.length,
      manual_items: manual,
      steps_doc: STEPS_DOC,
      cases_file: CASES_FILE,
      next: t('env.nextPlan', { runId: run.task.run_id, file: CASES_FILE }),
    };
  },
};

export const confirmTestPlanCommand: CommandDef = {
  name: 'confirm-test-plan',
  tier: 'general',
  options: { 'run-id': { type: 'string' }, 'approved-by': { type: 'string' }, reason: { type: 'string' } },
  run: async (a) => {
    const run = loadRun(reqToken(a, 'run-id'));
    assertNotTerminal(run);
    const by = optStr(a, 'approved-by');
    if (!by) fail('INVALID_ARGUMENT', t('analyze.approvedByRequired', { command: 'confirm-test-plan' }));
    const approvedBy = cleanApproverName(by);
    const stored = readJson<{ cases?: { id?: unknown }[] }>(runPath(run, CASES_FILE));
    if (!stored) return { command: 'confirm-test-plan', status: 'BLOCKED', reasons: [reason('SMOKE_PLAN_MISSING', 'env.smokePlanMissing')] };
    if (!analysisConfirmed(run)) {
      return { command: 'confirm-test-plan', status: 'NEED_USER', reasons: [reason('ANALYSIS_NOT_CONFIRMED', 'env.analysisChanged')] };
    }
    const caseIds = (stored.cases ?? []).map((c) => str(c.id));
    recordConfirmation(run, 'test-plan', TEST_PLAN_FILES, approvedBy, { note: protectText(optStr(a, 'reason') ?? ''), confirmed_at: now(), case_ids: caseIds });
    appendEvent(run.dir, 'test-plan-confirmed', { by: approvedBy, cases: caseIds.length });
    return {
      command: 'confirm-test-plan',
      status: 'DONE',
      case_ids: caseIds,
      next: t('env.nextAfterConfirm'),
    };
  },
};

export const smokePlanCommands: CommandDef[] = [smokePlanCommand, confirmTestPlanCommand];
