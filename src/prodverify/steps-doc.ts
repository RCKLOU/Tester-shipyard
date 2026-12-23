import type { Locale, MessageKey } from '../i18n/index.js';
import { t } from '../i18n/index.js';
import type { ProdEvidence } from './evidence.js';
import type { ManualItem, ProdCase } from './plan.js';

/** A table cell: a pipe is escaped, line breaks collapse, long text is cut. Empty reads as '-'. */
const cell = (s: string, max = 200): string => {
  const x = String(s ?? '').replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|');
  if (x === '') return '-';
  return x.length > max ? `${x.slice(0, max)}...` : x;
};

const WHY: Record<string, MessageKey> = {
  WRITES_DATA: 'env.pvWhyWritesData',
  PAGE_NOT_UNIQUE: 'env.pvWhyNotUnique',
  OVER_LIMIT: 'env.pvWhyOverLimit',
  NO_PAGE_EXTENSIONS: 'env.pvWhyNoExtensions',
  NO_PAGE: 'env.pvWhyNoPage',
  PAGE_REPEATED: 'env.pvWhyRepeated',
};

export interface StepsDocInput {
  runId: string;
  url: string;
  loginOrigins: string[];
  cases: ProdCase[];
  manual: ManualItem[];
  locale: Locale;
}

/** `prod-verify/steps.md`: numbered steps for the on-site engineer, the case table and the manual table. */
export function renderProdSteps(i: StepsDocInput): string {
  const L = i.locale;
  const out: string[] = [
    t('env.pvDocTitle', { runId: cell(i.runId) }, L),
    '',
    `1. ${t('env.pvDocStepRead', undefined, L)}`,
    `2. ${t('env.pvDocStepCheck', undefined, L)}`,
    `3. ${t('env.pvDocStepRequest', { runId: i.runId }, L)}`,
    `4. ${t('env.pvDocStepApprove', undefined, L)}`,
    `5. ${t('env.pvDocStepLogin', undefined, L)}`,
    '',
    t('env.pvDocMainUrl', { url: cell(i.url) }, L),
    t('env.pvDocLoginOrigins', { list: i.loginOrigins.length === 0 ? t('env.pvDocNone', undefined, L) : i.loginOrigins.map((o) => cell(o)).join(', ') }, L),
    '',
    t('env.pvDocLimit', undefined, L),
    '',
    t('env.pvDocIframe', undefined, L),
    '',
    t('env.pvDocVersion', undefined, L),
    '',
    t('env.pvDocCasesHead', undefined, L),
    '',
  ];
  if (i.cases.length === 0) out.push(t('env.pvDocNone', undefined, L));
  else {
    out.push(t('env.pvDocCasesCols', undefined, L), '|---|---|---|---|---|');
    for (const c of i.cases) {
      const page = c.steps.find((s) => s.action === 'goto')?.url ?? '';
      const what = c.steps.map((s) => s.action).join(', ');
      out.push(`| ${cell(c.id)} | ${cell(c.pr)} | ${cell(page)} | ${cell(what)} | ${cell(c.expected)} |`);
    }
  }
  out.push('', t('env.pvDocManualHead', undefined, L), '');
  if (i.manual.length === 0) out.push(t('env.pvDocNone', undefined, L));
  else {
    out.push(t('env.pvDocManualCols', undefined, L), '|---|---|---|---|---|');
    for (const m of i.manual) {
      const why = WHY[m.why] ? `${m.why}: ${t(WHY[m.why]!, undefined, L)}` : m.why;
      out.push(`| ${cell(m.pr)} | ${cell(m.role)} | ${cell(m.page)} | ${cell(m.expected)} | ${cell(why, 300)} |`);
    }
  }
  return `${out.join('\n')}\n`;
}

/** `prod-verify/result-<session>.md`: the verdict, the case table and the checklist hints, which are references only. */
export function renderProdResult(e: ProdEvidence, locale: Locale): string {
  const L = locale;
  const out: string[] = [
    t('env.pvResTitle', { session: cell(e.session) }, L),
    '',
    t('env.pvResVerdict', { result: e.result }, L),
    t('env.pvResBlocked', { count: e.blocked_navigations }, L),
    ...(e.guard_down ? [t('env.pvResGuardDown', undefined, L)] : []),
    '',
    t('env.pvResNote', undefined, L),
    '',
    t('env.pvResCasesHead', undefined, L),
    '',
  ];
  if (e.cases.length === 0) out.push(t('env.pvDocNone', undefined, L));
  else {
    out.push(t('env.pvResCasesCols', undefined, L), '|---|---|---|---|');
    for (const c of e.cases) out.push(`| ${cell(c.case)} | ${cell(c.pr)} | ${c.verdict} | ${cell(c.observed)} |`);
  }
  out.push('', t('env.pvResHintsHead', undefined, L), '', t('env.pvResHintsCols', undefined, L), '|---|---|---|');
  for (const h of e.hints) out.push(`| ${cell(h.id)} | ${h.hint} | ${cell(h.why, 300)} |`);
  return `${out.join('\n')}\n`;
}
