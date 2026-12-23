import fs from 'node:fs';
import path from 'node:path';
import { parseDeploymentSection } from '../analyze/pr-fields.js';
import { acceptanceFor } from '../commands/smoke-plan.js';
import type { PrDetailsFile } from '../commands/pr-details.js';
import type { SourceScope } from '../commands/acquire.js';
import { DEFAULT_LOGIN_REGEX, PROD_ACTIONS, prodGotoProblem } from '../browser/policy.js';
import type { Run } from '../core/run.js';
import { readJson } from '../core/store.js';
import { t } from '../i18n/index.js';
import { loadRepoConfig, PrFieldsConfig } from '../project/profile.js';
import { writesData, type AcceptanceRow } from '../run/render.js';

export const MAX_CASES_PER_PR = 10;
const MAX_VALUE = 200;

export interface PageRef {
  rel: string;
  pr: string;
  from: 'acceptance' | 'post_deploy' | 'changed';
  role: string;
  expected: string;
  item: string;
}

export interface ManualItem {
  pr: string;
  role: string;
  page: string;
  expected: string;
  why: string;
}

export interface ProdCase {
  id: string;
  pr: string;
  role: string;
  item: string;
  expected: string;
  steps: { action: string; url?: string; expect?: string; selector?: string }[];
}

export interface ProdPlan {
  run_id: string;
  url: string;
  base: string;
  origin: string;
  login_origins: string[];
  /** The login-page regex the checks use: the repo config's smoke.login_url_regex, else the default. Part of the binding. */
  login_regex: string;
  cases_sha256: string;
  steps_sha256: string;
  manual: ManualItem[];
  created_at: string;
}

export const prodDir = (run: Run): string => path.join(run.dir, 'prod-verify');

export function readPlan(run: Run): ProdPlan | null {
  return readJson<ProdPlan>(path.join(prodDir(run), 'plan.json'));
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const leaf = (p: string): string => p.slice(p.lastIndexOf('/') + 1);
const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const normRoot = (r: string): string => r.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');

/** Page settings of the run's source clone. */
export function prodSettings(run: Run): { exts: string[]; root: string; fields: PrFieldsConfig } {
  const { config } = loadRepoConfig(path.join(run.dir, 'source'), run.project.preset);
  return {
    exts: (config.prod_verify?.page_extensions ?? []).map((e) => e.toLowerCase()),
    root: normRoot(config.prod_verify?.web_root ?? ''),
    fields: config.pr_fields ?? PrFieldsConfig.parse({}),
  };
}

/** The login regex a production check uses: `smoke.login_url_regex` of the source clone's config, else the default. */
export function prodLoginRegex(run: Run): string {
  try {
    return loadRepoConfig(path.join(run.dir, 'source'), run.project.preset).config.smoke?.login_url_regex ?? DEFAULT_LOGIN_REGEX;
  } catch {
    return DEFAULT_LOGIN_REGEX;
  }
}

/** Page files under `webRoot` of the clone, as paths relative to `webRoot` with '/', sorted. Skips .git and node_modules. */
export function pageIndex(sourceDir: string, webRoot: string, exts: string[]): string[] {
  const want = exts.map((e) => e.toLowerCase());
  const start = path.join(sourceDir, ...normRoot(webRoot).split('/').filter(Boolean));
  const out: string[] = [];
  const walk = (dir: string, rel: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      const r = rel === '' ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) {
        if (e.name === '.git' || e.name === 'node_modules') continue;
        walk(path.join(dir, e.name), r);
      } else if (e.isFile() && want.includes(path.extname(e.name).toLowerCase())) out.push(r);
    }
  };
  if (want.length > 0) walk(start, '');
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Index entries a page text names: an exact path first, else by file name (or path suffix). */
function match(text: string, index: string[]): string[] {
  const n = text.trim().replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  if (n === '') return [];
  const exact = index.filter((r) => r.toLowerCase() === n);
  if (exact.length > 0) return exact;
  if (!n.includes('/')) return index.filter((r) => leaf(r).toLowerCase() === n);
  return index.filter((r) => r.toLowerCase().endsWith(`/${n}`));
}

/** Words of `text` that end in a page extension. */
function pageTokens(text: string, exts: string[]): string[] {
  return text
    .split(/[\s,;，；、"'`()（）|]+/)
    .map((w) => w.replace(/[.。:：]+$/, ''))
    .filter((w) => w !== '' && exts.some((e) => w.toLowerCase().endsWith(e)));
}

interface PrInfo {
  pr: string;
  rows: AcceptanceRow[];
  postDeploy: string;
  files: string[];
}

function scopePrs(run: Run): string[] {
  return (run.task.testing_scope?.prs ?? []).map(String);
}

function prInfos(run: Run, fields: PrFieldsConfig): PrInfo[] {
  const acc = acceptanceFor(run, fields);
  const details = readJson<PrDetailsFile>(path.join(run.dir, 'scope', 'pr-details.json'));
  const source = readJson<SourceScope>(path.join(run.dir, 'scope', 'source.json'));
  return scopePrs(run).map((pr) => {
    const body = details?.prs.find((d) => d.pr === pr)?.body ?? '';
    return {
      pr,
      rows: acc.find((a) => a.pr === pr)?.rows ?? [],
      postDeploy: body === '' ? '' : (parseDeploymentSection(body, fields).fields.post_deploy ?? ''),
      files: source?.prs.find((p) => p.pr === pr)?.files ?? [],
    };
  });
}

function changedPages(info: PrInfo, root: string, index: string[]): string[] {
  const prefix = root === '' ? '' : `${root}/`;
  return info.files
    .map((f) => f.replace(/\\/g, '/'))
    .filter((f) => f.startsWith(prefix))
    .map((f) => f.slice(prefix.length))
    .filter((rel) => index.includes(rel));
}

/** Every page file a PR names (acceptance, post_deploy) or changes. */
function namedPages(info: PrInfo, index: string[], exts: string[], root: string): Set<string> {
  const out = new Set<string>();
  for (const r of info.rows) {
    const tok = pageTokens(r.page, exts)[0] ?? r.page;
    for (const m of match(tok, index)) out.add(m);
  }
  for (const tok of pageTokens(info.postDeploy, exts)) for (const m of match(tok, index)) out.add(m);
  for (const c of changedPages(info, root, index)) out.add(c);
  return out;
}

const digits = (pr: string): string => pr.replace(/\D/g, '');

/** Cases for every scope PR and the items left for a person. */
export function autoCases(run: Run, index: string[]): { cases: ProdCase[]; manual: ManualItem[] } {
  const { exts, root, fields } = prodSettings(run);
  const cases: ProdCase[] = [];
  const manual: ManualItem[] = [];
  for (const info of prInfos(run, fields)) {
    const refs: PageRef[] = [];
    const mine: ManualItem[] = [];
    const add = (r: PageRef): void => {
      if (!refs.some((x) => x.rel === r.rel)) refs.push(r);
    };
    info.rows.forEach((r, n) => {
      const item = info.rows.length === 1 ? `${info.pr}-smoke` : `${info.pr}-smoke-${n + 1}`;
      const m = (why: string): void => void mine.push({ pr: info.pr, role: r.role, page: r.page, expected: r.expected, why });
      if (writesData(r)) return m('WRITES_DATA');
      if (exts.length === 0) return m('NO_PAGE_EXTENSIONS');
      const hits = match(pageTokens(r.page, exts)[0] ?? r.page, index);
      if (hits.length !== 1) return m('PAGE_NOT_UNIQUE');
      // Only acceptance rows are in refs at this point: a second row on the same page would get no case.
      if (refs.some((x) => x.rel === hits[0])) return m('PAGE_REPEATED');
      add({ rel: hits[0]!, pr: info.pr, from: 'acceptance', role: r.role, expected: r.expected, item });
    });
    if (exts.length > 0) {
      for (const tok of pageTokens(info.postDeploy, exts)) {
        const hits = match(tok, index);
        if (hits.length === 1) add({ rel: hits[0]!, pr: info.pr, from: 'post_deploy', role: '', expected: '', item: '' });
        else mine.push({ pr: info.pr, role: '', page: tok, expected: '', why: 'PAGE_NOT_UNIQUE' });
      }
      for (const rel of changedPages(info, root, index)) add({ rel, pr: info.pr, from: 'changed', role: '', expected: '', item: '' });
    }
    refs.forEach((ref, i) => {
      if (i < MAX_CASES_PER_PR) {
        cases.push({
          id: `PV${digits(info.pr)}-${i + 1}`,
          pr: info.pr,
          role: ref.role,
          item: ref.item,
          expected: ref.expected,
          steps: [
            { action: 'goto', url: ref.rel },
            { action: 'expect-path', expect: `${escRe(ref.rel)}$` },
          ],
        });
      } else mine.push({ pr: info.pr, role: ref.role, page: ref.rel, expected: ref.expected, why: 'OVER_LIMIT' });
    });
    if (refs.length === 0 && mine.length === 0) mine.push({ pr: info.pr, role: '', page: '', expected: '', why: 'NO_PAGE' });
    manual.push(...mine);
  }
  return { cases, manual };
}

/** Issue lines for an AI-written cases file (`[]` or `{ cases: [] }`); each starts with the case id. [] = valid. */
export function validateCases(run: Run, index: string[], cases: unknown): string[] {
  const list = Array.isArray(cases) ? cases : isObj(cases) && Array.isArray(cases.cases) ? cases.cases : null;
  if (list === null || list.length === 0) return [t('env.pvNoCases')];
  const { exts, root, fields } = prodSettings(run);
  const infos = prInfos(run, fields);
  const prs = scopePrs(run);
  const issues: string[] = [];
  const seen = new Set<string>();
  for (const c of list) {
    const id = isObj(c) ? str(c.id) : '';
    if (!isObj(c) || id === '') {
      issues.push(t('env.pvNoId'));
      continue;
    }
    const add = (code: string, key: Parameters<typeof t>[0]): void => void issues.push(`${id}: ${code}: ${t(key)}`);
    if (seen.has(id)) add('DUPLICATE_ID', 'env.pvDuplicateId');
    seen.add(id);
    const pr = str(c.pr);
    if (!prs.includes(pr)) add('NOT_IN_SCOPE', 'env.pvNotInScope');
    const item = str(c.item);
    const own = `${pr}-smoke-`;
    const numbered = item.startsWith(own) && /^\d+$/.test(item.slice(own.length));
    if (item !== '' && item !== `${pr}-smoke` && !numbered) add('ITEM_INVALID', 'env.pvItemInvalid');
    const rawSteps = Array.isArray(c.steps) ? c.steps : [];
    const steps = rawSteps.filter(isObj);
    if (steps.length !== rawSteps.length || steps.length === 0) add('NO_STEPS', 'env.pvNoSteps');
    if (steps.some((s) => !(PROD_ACTIONS as readonly string[]).includes(str(s.action)))) add('READ_ONLY', 'env.pvReadOnly');
    if (!steps.some((s) => str(s.action).startsWith('expect-'))) add('NO_ASSERTION', 'env.pvNoAssertion');
    if (steps.some((s) => s.action === 'expect-dialog' && str(s.expect) === '')) add('DIALOG_NEEDS_TEXT', 'env.pvDialogNeedsText');
    if (steps.some((s) => [s.selector, s.expect].some((v) => typeof v === 'string' && (v.length > MAX_VALUE || /[\r\n]/.test(v))))) {
      add('VALUE_TOO_LONG', 'env.pvValueTooLong');
    }
    const named = prs.includes(pr) ? namedPages(infos.find((i) => i.pr === pr)!, index, exts, root) : new Set<string>();
    for (const s of steps.filter((x) => x.action === 'goto')) {
      const rel = str(s.url);
      if (prodGotoProblem(rel) !== null) add('PROD_GOTO_INVALID', 'env.pvGotoInvalid');
      else if (!index.includes(rel)) add('PAGE_NOT_FOUND', 'env.pvPageNotFound');
      else if (prs.includes(pr) && !named.has(rel)) add('PAGE_NOT_IN_PR', 'env.pvPageNotInPr');
    }
  }
  return issues;
}
