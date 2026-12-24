import fs from 'node:fs';
import path from 'node:path';
import { git } from '../core/git.js';
import { protectText } from '../core/redact.js';
import type { RulePackIssue } from '../analyze/rule-packs.js';
import type { Run } from '../core/run.js';
import { t, type Locale } from '../i18n/index.js';
import { appendEvent, projectDir } from '../core/store.js';

export interface SummaryPr {
  pr: string;
  title: string;
  files: number;
  kinds: string[];
  detailsImported: boolean;
}

export interface SummaryConfigRow {
  path: string;
  parse_failed: boolean;
  added?: string[];
  removed?: string[];
  changed?: string[];
}

export interface ChangeSummaryInput {
  project: string;
  runId: string;
  baseline: string;
  baselineSource: string;
  target: string;
  risk: string;
  depth: string;
  generated: string;
  locale: Locale;
  prs: SummaryPr[];
  unmapped: { commit: string; subject: string; files: number; kinds: string[] }[];
  migrations: { path: string; deleted: boolean; role?: string; timing?: string; order_label?: string }[];
  configs: SummaryConfigRow[];
  gaps: string[];
  humanActions: string[];
  /** Set only when the repo config names rule packs; the section is rendered only then. */
  rulePackIssues?: RulePackIssue[];
}

/** A table cell: no pipes and no line breaks, so a title cannot break the table. */
export const cell = (s: string): string => s.replace(/\|/g, '/').replace(/\s+/g, ' ').trim();
const bullets = (items: string[], locale: Locale): string =>
  items.length === 0 ? t('analyze.docNone', undefined, locale) : items.map((i) => `- ${i}`).join('\n');

function migrationLine(m: ChangeSummaryInput['migrations'][number], locale: Locale): string {
  const parts = [
    m.deleted ? t('analyze.docDeleted', undefined, locale) : '',
    m.role && m.role !== 'apply' ? m.role : '',
    m.timing && m.timing !== 'unknown' ? t('analyze.docTiming', { timing: m.timing }, locale) : '',
    m.order_label ? t('analyze.docOrder', { order: m.order_label }, locale) : '',
  ].filter((x) => x !== '');
  return `\`${m.path}\`${parts.length > 0 ? ` (${parts.join(', ')})` : ''}`;
}

/** The rule names of an issue, or why the file was not scanned. */
export function rulePackDetail(i: RulePackIssue, locale: Locale): string {
  if (!i.skipped) return i.rules.join(', ');
  const reason = t(i.skipped === 'too-large' ? 'analyze.rulePackTooLarge' : 'analyze.rulePackScanError', undefined, locale);
  return t('analyze.rulePackNotScanned', { reason }, locale);
}

function rulePackSection(issues: RulePackIssue[], locale: Locale): string[] {
  const lines = issues.map((i) => t('analyze.docRulePackLine', { path: i.path, detail: rulePackDetail(i, locale) }, locale));
  return [t('analyze.docHeadRulePack', undefined, locale), '', t('analyze.docNoteRulePack', undefined, locale), '', bullets(lines, locale), ''];
}

function configLine(c: SummaryConfigRow, locale: Locale): string {
  if (c.parse_failed) return t('analyze.docConfigUnparsed', { path: c.path }, locale);
  const parts = [
    ['analyze.docKeysAdded', c.added],
    ['analyze.docKeysRemoved', c.removed],
    ['analyze.docKeysChanged', c.changed],
  ] as const;
  const shown = parts
    .filter(([, keys]) => (keys ?? []).length > 0)
    .map(([key, keys]) => t(key, { keys: (keys ?? []).join(', ') }, locale));
  const text = shown.length > 0 ? shown.join('; ') : t('analyze.docNoKeyChanges', undefined, locale);
  return t('analyze.docConfigLine', { path: c.path, text }, locale);
}

/** The text of `delivery/01_change-summary.md`. It lists key names only, never values, and never PR body text. */
export function renderChangeSummary(s: ChangeSummaryInput): string {
  const L = s.locale;
  const rows = [
    ...s.prs.map(
      (p) =>
        `| ${cell(p.pr)} | ${cell(p.title)} | ${p.files} | ${p.kinds.join(', ')} | ${p.detailsImported ? t('analyze.docImported', undefined, L) : t('analyze.docNotImported', undefined, L)} |`,
    ),
    ...s.unmapped.map((u) => `| ${t('analyze.docNoPr', undefined, L)} ${u.commit.slice(0, 8)} | ${cell(u.subject)} | ${u.files} | ${u.kinds.join(', ')} | - |`),
  ];
  // zh-TW keeps the section heading plain and puts the "paths only" remark on its own line; en has no such line.
  const note = (key: 'analyze.docNoteMigrations' | 'analyze.docNoteConfig'): string[] => {
    const n = t(key, undefined, L);
    return n === '' ? [] : [n, ''];
  };
  return (
    [
      t('analyze.docTitle', { project: s.project }, L),
      '',
      t('analyze.docRun', { runId: s.runId }, L),
      t('analyze.docBaseline', { baseline: s.baseline, source: s.baselineSource }, L),
      t('analyze.docTarget', { target: s.target }, L),
      t('analyze.docRisk', { risk: s.risk, depth: s.depth }, L),
      t('analyze.docGenerated', { generated: s.generated }, L),
      '',
      t('analyze.docHeadDelivered', undefined, L),
      '',
      t('analyze.docTableHead', undefined, L),
      '|---|---|---|---|---|',
      ...rows,
      '',
      t('analyze.docHeadMigrations', undefined, L),
      '',
      ...note('analyze.docNoteMigrations'),
      bullets(s.migrations.map((m) => migrationLine(m, L)), L),
      '',
      ...(s.rulePackIssues ? rulePackSection(s.rulePackIssues, L) : []),
      t('analyze.docHeadConfig', undefined, L),
      '',
      ...note('analyze.docNoteConfig'),
      bullets(s.configs.map((c) => configLine(c, L)), L),
      '',
      t('analyze.docHeadGaps', undefined, L),
      '',
      bullets(s.gaps, L),
      '',
      t('analyze.docHeadActions', undefined, L),
      '',
      bullets(s.humanActions, L),
      '',
    ].join('\n')
  );
}

/** `CHG` with no PR, `PR1-PR2` for one to three, `<first>-<last>` for more. A bare number becomes `PR<n>`. */
function prLabel(run: Run): string {
  const prs = (run.task.testing_scope?.prs ?? []).map((p) => {
    const s = String(p);
    return /^\d+$/.test(s) ? `PR${s}` : s;
  });
  if (prs.length === 0) return 'CHG';
  return prs.length <= 3 ? prs.join('-') : `${prs[0]}-${prs[prs.length - 1]}`;
}

/** `<yyyyMMdd>_<PR label>_<runId>`; the date is the first 8 characters of the run id. */
const docFolderName = (run: Run): string => `${run.task.run_id.slice(0, 8)}_${prLabel(run)}_${run.task.run_id}`;

/** The nearest existing ancestor of `p` resolved through links, plus the part that does not exist yet. */
function resolveLoose(p: string): string {
  let head = path.resolve(p);
  const tail: string[] = [];
  while (!fs.existsSync(head)) {
    const up = path.dirname(head);
    if (up === head) break;
    tail.unshift(path.basename(head));
    head = up;
  }
  let real = head;
  try {
    real = fs.realpathSync.native(head);
  } catch {
    /* keep the unresolved path */
  }
  return path.join(real, ...tail);
}

const norm = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);

/** True when `child` is `parent` or below it. */
function isInside(parent: string, child: string): boolean {
  const rel = path.relative(norm(parent), norm(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Copies a run document to `<docs.mirror_to>/docs/shipyard-oss/<doc folder>/`. Only runs when `docs.mirror_to` is set.
 * Inside a Git work tree the mirror folder is added once to `.git/info/exclude`; if it still is not ignored, nothing is copied.
 * Any failure is a skip reason plus a `docs-mirror` event; it never throws and never changes the run.
 */
export function publishDocsMirror(run: Run, relPath: string): { copied: boolean; skip?: string } {
  const mirror = run.project.docs?.mirror_to;
  if (!mirror) return { copied: false, skip: 'no mirror configured' };
  const folder = docFolderName(run);
  const name = path.basename(relPath);
  let result = 'copied';
  let excludeAdded = '';
  try {
    if (!path.isAbsolute(mirror)) throw new Error(`DOCS_MIRROR_NOT_ABSOLUTE: ${mirror}`);
    if (isInside(resolveLoose(path.join(run.dir, 'source')), resolveLoose(mirror))) {
      throw new Error(`DOCS_MIRROR_IN_CLONE: ${mirror} is inside the disposable clone`);
    }
    const root = path.join(mirror, 'docs', 'shipyard-oss');
    const target = path.join(root, folder, name);
    let probe = path.resolve(root);
    while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
    const topRes = git(['rev-parse', '--show-toplevel'], probe);
    const top = topRes.code === 0 ? (topRes.out[0] ?? '') : '';
    if (top !== '' && git(['check-ignore', '-q', '--', target], probe).code !== 0) {
      const realTop = resolveLoose(top);
      const realRoot = resolveLoose(root);
      if (norm(realTop) === norm(realRoot) || !isInside(realTop, realRoot)) {
        throw new Error(`DOCS_MIRROR_NOT_IGNORED: ${mirror} is the root of the Git work tree ${top}`);
      }
      const pattern = `/${path.relative(realTop, realRoot).split(path.sep).join('/')}/`;
      const ex = git(['rev-parse', '--git-path', 'info/exclude'], probe).out[0] ?? '';
      const excludePath = path.isAbsolute(ex) ? ex : path.resolve(probe, ex);
      fs.mkdirSync(path.dirname(excludePath), { recursive: true });
      const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
      if (!existing.split(/\r?\n/).includes(pattern)) {
        fs.appendFileSync(excludePath, `\n# Shipyard document mirror (local only, never committed)\n${pattern}\n`, 'utf8');
        excludeAdded = `${pattern} -> ${excludePath}`;
      }
      if (git(['check-ignore', '-q', '--', target], probe).code !== 0) {
        throw new Error(
          `DOCS_MIRROR_NOT_IGNORED: ${mirror} is inside the Git work tree ${top} and is still not ignored after adding ${pattern} to ${excludePath} (tracked files there?)`,
        );
      }
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(run.dir, ...relPath.split('/')), target);
  } catch (e) {
    result = `skipped: ${protectText((e as Error).message)}`;
  }
  appendEvent(run.dir, 'docs-mirror', { file: name, mirror: path.join(mirror, 'docs', 'shipyard-oss', folder), result, exclude_added: excludeAdded });
  return result === 'copied' ? { copied: true } : { copied: false, skip: result.slice('skipped: '.length) };
}

/**
 * Copies a run document (path relative to the run folder) to `projects/<id>/docs/<doc folder>/` and mirrors it.
 * Returns the copied path, or `''` when the file does not exist. The mirror never affects the result.
 */
export function publishProjectDoc(run: Run, relPath: string): string {
  const src = path.join(run.dir, ...relPath.split('/'));
  const dest = path.join(projectDir(run.task.project_id), 'docs', docFolderName(run), path.basename(src));
  try {
    if (!fs.statSync(src).isFile()) return '';
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  } catch (e) {
    appendEvent(run.dir, 'project-doc', { file: path.basename(src), result: `skipped: ${protectText((e as Error).message)}` });
    return '';
  }
  publishDocsMirror(run, relPath);
  return dest;
}

/**
 * Deletes a run document and its `projects/<id>/docs/` copy, so an earlier version never stands in for a verdict that no longer holds.
 * The mirror is left alone: it is the person's folder, and the run record says the document was withdrawn.
 */
export function withdrawProjectDoc(run: Run, relPath: string): void {
  const src = path.join(run.dir, ...relPath.split('/'));
  const dest = path.join(projectDir(run.task.project_id), 'docs', docFolderName(run), path.basename(src));
  const had = fs.existsSync(src) || fs.existsSync(dest);
  fs.rmSync(src, { force: true });
  fs.rmSync(dest, { force: true });
  if (had) appendEvent(run.dir, 'project-doc', { file: path.basename(src), result: 'withdrawn' });
}

export interface SmokeStep {
  action: string;
  selector?: string;
  value?: string;
  url?: string;
  expect?: string;
}

export interface SmokeCaseRow {
  id: string;
  pr: string;
  role: string;
  item: string;
  steps: SmokeStep[];
}

export interface AcceptanceRow {
  role: string;
  page: string;
  action: string;
  expected: string;
  writes: string;
}

export interface SmokeStepsInput {
  runId: string;
  environment: string;
  baseline: string;
  target: string;
  prs: string[];
  unmappedCommits: number;
  cases: SmokeCaseRow[];
  /** Acceptance rows quoted from PR descriptions; untrusted text, shown as reference only. */
  acceptance: { pr: string; rows: AcceptanceRow[] }[];
  humanActions: string[];
  noSite: boolean;
  locale: Locale;
}

/** A cell of the smoke tables: a pipe is escaped, line breaks collapse, long text is cut. */
const smokeCell = (s: string, max = 300): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return (t.length > max ? `${t.slice(0, max)}...` : t).replace(/\|/g, '\\|');
};

/** PR text or other untrusted text as an inline quote: one line, cut, and every markdown character escaped so it cannot form a heading, link, image, tag, fence or list item. */
const quoted = (s: string, max = 300): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  const cut = t.length > max ? `${t.slice(0, max)}...` : t;
  return `"${cut.replace(/[\\`*_{}[\]<>()#+\-!|~&"]/g, '\\$&')}"`;
};

/** True when the acceptance row says the action writes data. */
export const writesData = (r: AcceptanceRow): boolean => /^(是|yes)/i.test(r.writes);

const isExpect = (action: string): boolean => action.startsWith('expect-');

/** The doc text of one step; `sel`, `val` and `exp` are shown as given. */
export function smokeStepText(s: SmokeStep, locale: Locale): string {
  const p = { sel: s.selector ?? '', val: s.value ?? '', exp: s.expect ?? '', url: s.url ?? '' };
  switch (s.action) {
    case 'goto':
      return t('env.stepGoto', p, locale);
    case 'click':
      return t('env.stepClick', p, locale);
    case 'select':
      return t('env.stepSelect', p, locale);
    case 'fill':
      return t('env.stepFill', p, locale);
    case 'press':
      return t('env.stepPress', p, locale);
    case 'upload':
      return t('env.stepUpload', p, locale);
    case 'expect-visible':
      return t('env.stepExpectVisible', p, locale);
    case 'expect-hidden':
      return t('env.stepExpectHidden', p, locale);
    case 'expect-text':
      return t('env.stepExpectText', p, locale);
    case 'expect-count':
      return t('env.stepExpectCount', p, locale);
    case 'expect-path':
      return t('env.stepExpectPath', p, locale);
    case 'expect-dialog':
      return t('env.stepExpectDialog', p, locale);
    case 'check-login':
      return t('env.stepCheckLogin', undefined, locale);
    default:
      return s.action;
  }
}

/** The text of `delivery/02_smoke-steps.md`, in the run's locale. PR description text appears only in the quoted reference section. */
export function renderSmokeSteps(s: SmokeStepsInput): string {
  const L = s.locale;
  const caseRows = s.cases.map((c) => {
    const steps = c.steps.filter((x) => !isExpect(x.action)).map((x) => smokeCell(smokeStepText(x, L)));
    const expects = c.steps.filter((x) => isExpect(x.action)).map((x) => smokeCell(smokeStepText(x, L)));
    return `| ${smokeCell(c.id)} | ${smokeCell(c.pr)} | ${smokeCell(c.role)} | ${smokeCell(c.item)} | ${steps.length > 0 ? steps.join('<br>') : t('env.docCurrentPage', undefined, L)} | ${expects.join('<br>')} |`;
  });
  const manual = [
    ...s.acceptance.flatMap((a) =>
      a.rows.filter(writesData).map((r) => `| ${smokeCell(a.pr)} | ${quoted(r.role)} | ${quoted(r.page)} | ${quoted(r.action)} | ${quoted(r.expected)} | ${t('env.docWritesData', { pr: smokeCell(a.pr) }, L)} |`),
    ),
    ...s.humanActions.map((h) => `| - | - | - | ${smokeCell(h)} | - | ${t('env.docListedByAnalysis', undefined, L)} |`),
  ];
  const acceptance = s.acceptance.flatMap((a) => a.rows.map((r) => `| ${smokeCell(a.pr)} | ${quoted(r.role)} | ${quoted(r.page)} | ${quoted(r.action)} | ${quoted(r.expected)} |`));
  return (
    [
      t('env.docTitle', undefined, L),
      '',
      t('env.docRun', { runId: s.runId, environment: s.environment }, L),
      t('env.docVersion', { baseline: s.baseline.slice(0, 8), target: s.target.slice(0, 8) }, L),
      t('env.docScope', { prs: s.prs.join(', '), count: s.unmappedCommits }, L),
      t('env.docHow', undefined, L),
      '',
      t('env.docHeadCases', undefined, L),
      '',
      ...(s.noSite
        ? [t('env.docNoSite', { code: 'NO_SITE' }, L)]
        : [t('env.docCaseHead', undefined, L), '|---|---|---|---|---|---|', ...caseRows]),
      '',
      t('env.docHeadManual', undefined, L),
      '',
      ...(manual.length === 0 ? [t('env.docNone', undefined, L)] : [t('env.docManualHead', undefined, L), '|---|---|---|---|---|---|', ...manual]),
      '',
      t('env.docHeadAcceptance', undefined, L),
      '',
      ...(acceptance.length === 0
        ? [t('env.docNoAcceptance', undefined, L)]
        : [t('env.docQuotedFrom', undefined, L), '', t('env.docAcceptHead', undefined, L), '|---|---|---|---|---|', ...acceptance]),
      '',
      t('env.docHeadPass', undefined, L),
      '',
      t('env.docPass1', undefined, L),
      t('env.docPass2', undefined, L),
      t('env.docPass3', undefined, L),
      '',
      t('env.docConfirm', { runId: s.runId }, L),
      '',
    ].join('\n')
  );
}
