import { caseVerdict, type StepRecord } from '../browser/policy.js';
import { t } from '../i18n/index.js';
import type { ProdCase } from './plan.js';

export type ProdVerdict = 'PASS' | 'FAIL' | 'INCOMPLETE';

export interface ProdCaseResult {
  case: string;
  pr: string;
  item: string;
  verdict: 'PASS' | 'FAIL' | 'UNKNOWN' | 'NOT_RUN';
  observed: string;
}

export type HintValue = 'PASS' | 'FAIL' | 'no_hint';
const H_PASS: HintValue = 'PASS';
const H_FAIL: HintValue = 'FAIL';
const H_NONE: HintValue = 'no_hint';

export interface ChecklistHint {
  id: string;
  hint: HintValue;
  why: string;
}

export interface ProdEvidence {
  run_id: string;
  session: string;
  approval_binding: string;
  cases_sha256: string;
  result: ProdVerdict;
  cases: ProdCaseResult[];
  hints: ChecklistHint[];
  blocked_navigations: number;
  guard_down: boolean;
  created_at: string;
}

/** Any FAIL is FAIL. An empty plan is never PASS. Else an unknown or unrun case, a blocked navigation or a dead guard makes it INCOMPLETE. Else PASS. */
export function prodVerdict(cases: ProdCaseResult[], blockedNavigations: number, guardDown = false): ProdVerdict {
  if (cases.some((c) => c.verdict === 'FAIL')) return 'FAIL';
  if (cases.length === 0) return 'INCOMPLETE';
  if (cases.some((c) => c.verdict === 'UNKNOWN' || c.verdict === 'NOT_RUN') || blockedNavigations > 0 || guardDown) return 'INCOMPLETE';
  return 'PASS';
}

/** One result per planned case, taken from the records of the session; a case with no record is NOT_RUN. */
export function caseResults(plan: ProdCase[], records: StepRecord[], headed: boolean): ProdCaseResult[] {
  return plan.map((c) => {
    const steps = records.filter((r) => r.case === c.id);
    if (steps.length === 0) return { case: c.id, pr: c.pr, item: c.item, verdict: 'NOT_RUN', observed: t('env.pvObservedNotRun') };
    const { verdict, observed } = caseVerdict(steps, headed);
    return { case: c.id, pr: c.pr, item: c.item, verdict, observed };
  });
}

/** Step records carry a path, not a URL, so the login regex is tested on the path itself. */
function isLoginPath(loginRegex: string, p: string): boolean {
  try {
    return new RegExp(loginRegex, 'i').test(p);
  } catch {
    return true; // an invalid regex fails closed: no path counts as a usable page
  }
}

const hasAssertion = (c: ProdCase | undefined): boolean => (c?.steps ?? []).some((s) => s.action === 'expect-text' || s.action === 'expect-visible');

/** Suggestions for the delivery checklist. They are references for the person, never a verdict. */
export function checklistHints(templateIds: string[], cases: ProdCaseResult[], records: StepRecord[], loginRegex: string, plan: ProdCase[]): ChecklistHint[] {
  const none = (id: string, key: 'env.pvHintNone' | 'env.pvHintVersion'): ChecklistHint => ({ id, hint: H_NONE, why: t(key) });
  return templateIds.map((id): ChecklistHint => {
    if (id === 'version-identity') return none(id, 'env.pvHintVersion');
    if (id === 'site-available') {
      const ok = records.some((r) => r.action === 'goto' && typeof r.status === 'number' && r.status < 400 && !isLoginPath(loginRegex, r.path ?? ''));
      return ok ? { id, hint: H_PASS, why: t('env.pvHintSite') } : none(id, 'env.pvHintNone');
    }
    const m = /^(.+)-smoke(?:-\d+)?$/.exec(id);
    if (!m) return none(id, 'env.pvHintNone');
    const mine = cases.filter((c) => c.item === id);
    if (mine.length === 0) return none(id, 'env.pvHintNone');
    if (mine.some((c) => c.verdict === 'FAIL')) return { id, hint: H_FAIL, why: t('env.pvHintSmokeFail') };
    const allPass = mine.every((c) => c.verdict === 'PASS');
    const asserted = mine.every((c) => hasAssertion(plan.find((p) => p.id === c.case)));
    return allPass && asserted ? { id, hint: H_PASS, why: t('env.pvHintSmokePass') } : none(id, 'env.pvHintNone');
  });
}
