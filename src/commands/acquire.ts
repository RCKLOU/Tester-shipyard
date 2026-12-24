import fs from 'node:fs';
import path from 'node:path';
import { changeKind, kindRules } from '../analyze/changes.js';
import { confirmationValid, gateValid, recordConfirmation, saveGate, scopeHash } from '../core/gates.js';
import { git } from '../core/git.js';
import { cleanApproverName } from '../core/human.js';
import { assertSafeToken, protectDeep, protectText } from '../core/redact.js';
import { fail, ShipyardError, type Args, type CommandDef, type Result } from '../core/result.js';
import { assertNotTerminal, loadRun, saveTask, type Run } from '../core/run.js';
import { setPhaseStatus, setRunState, stopPhase } from '../core/state.js';
import { appendEvent, deploymentsDir, projectDir, readJson, writeJsonAtomic } from '../core/store.js';
import { evaluateG1 } from '../gates/g1.js';
import { adapterFor } from '../platform/index.js';
import type { PlatformAdapter } from '../platform/types.js';
import { lastHistoryEvent } from '../deploy/records.js';
import { reason, t } from '../i18n/index.js';
import { syncRun } from '../project/knowledge.js';
import { loadRepoConfig, repoConfigSha, type RepoConfig } from '../project/profile.js';

const now = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
const PHASE = '01_acquire';
const SCOPE_FILES = ['scope/source.json'];

/** Ordered change-kind rules (`change_kinds` of the repo config); the first match wins, no match is `code`. */
export type RuleSet = { kind: string; regex: string }[];

export function classifyChange(file: string, rules: RuleSet): string {
  return changeKind(file, rules);
}

/** One PR in `scope/source.json` (`prs`), newest first. Pre-merge entries have `merged_at: null`. */
export interface PrScope {
  pr: string;
  number: number;
  title: string;
  merge_commit: string;
  merged_at: string | null;
  pre_merge?: true;
  commits: string[];
  files: string[];
}

export interface UnmappedCommit {
  commit: string;
  subject: string;
  files: string[];
}

export interface ScopeSelection {
  kind: 'pr-number' | 'completion-date' | 'pull-request';
  label: string;
  from_pr: number | null;
  to_pr: number | null;
  since: string | null;
  until: string | null;
  selected_prs: string[];
  outside_selection: string[];
  already_in_baseline: string[];
  prs_not_merged: string[];
  pre_merge: PreMerge | null;
}

export interface PreMerge {
  pr: string;
  merge_ref: string;
  merge_preview: string;
  pr_head: string;
  source_branch: string;
  branch_head_at_fetch: string;
  branch_moved: boolean;
}

/** `scope/source.json`. */
export interface SourceScope {
  run_id: string;
  repo_url: string;
  branch: string;
  target_sha: string;
  target_tree: string;
  remote_head: string;
  baseline_sha: string;
  baseline_source: string;
  selection: ScopeSelection | null;
  prs: PrScope[];
  unmapped_commits: UnmappedCommit[];
  delivery_files: { path: string; kind: string }[];
  scope_hash: string;
  acquired_at: string;
}

// ---------------------------------------------------------------- argument parsing

export function optStr(a: Args, k: string): string | undefined {
  const v = a[k];
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || v === '') fail('INVALID_ARGUMENT', t('project.argNeedsValue', { name: k }));
  return v;
}

export function reqToken(a: Args, k: string): string {
  const v = optStr(a, k);
  if (!v) fail('INVALID_ARGUMENT', t('core.argRequired', { name: k }));
  assertSafeToken(v, `--${k}`);
  return v;
}

function optInt(a: Args, k: string): number {
  const v = optStr(a, k);
  if (v === undefined) return 0;
  if (!/^-?\d+$/.test(v)) fail('INVALID_ARGUMENT', t('analyze.argWholeNumber', { name: k }));
  return Number(v);
}

function optDate(a: Args, k: string): string {
  const v = optStr(a, k);
  if (v === undefined) return '';
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  const ok = d && new Date(Date.UTC(+d[1]!, +d[2]! - 1, +d[3]!)).toISOString().slice(0, 10) === v;
  return ok ? v : '\0';
}

function excludedPrs(a: Args): number[] {
  const raw = a['exclude-pr'];
  const list = raw === undefined ? [] : Array.isArray(raw) ? raw : [String(raw)];
  const out: number[] = [];
  for (const item of list) {
    for (const part of item.split(',')) {
      const n = part.trim().replace(/^PR/i, '');
      if (!/^\d+$/.test(n)) fail('INVALID_ARGUMENT', t('analyze.excludePrNotNumber', { part }));
      out.push(Number(n));
    }
  }
  return out;
}

type Request =
  | { kind: 'none' }
  | { kind: 'pr-number'; from: number; to: number }
  | { kind: 'completion-date'; since: string; until: string }
  | { kind: 'pull-request'; pr: number };

/** Argument rules of REF2 1.2. Every violation is INVALID_ARGUMENT. */
function parseSelection(a: Args): { req: Request; targetSha: string; baselineSha: string } {
  const from = optInt(a, 'from-pr');
  const to = optInt(a, 'to-pr');
  const since = optDate(a, 'since');
  const until = optDate(a, 'until');
  const pr = optInt(a, 'pull-request');
  const targetSha = optStr(a, 'target-sha') ?? '';
  const baselineSha = optStr(a, 'baseline-sha') ?? '';
  if (pr !== 0) {
    if (from !== 0 || to !== 0 || since !== '' || until !== '' || targetSha || baselineSha) {
      fail('INVALID_ARGUMENT', t('analyze.pullRequestCombined'));
    }
    if (pr < 0) fail('INVALID_ARGUMENT', t('analyze.pullRequestNumber'));
    return { req: { kind: 'pull-request', pr }, targetSha, baselineSha };
  }
  const hasPr = from !== 0 || to !== 0;
  const hasDate = since !== '' || until !== '';
  if (hasPr && hasDate) {
    fail('INVALID_ARGUMENT', t('analyze.rangeBoth'));
  }
  if ((hasPr || hasDate) && targetSha) fail('INVALID_ARGUMENT', t('analyze.targetShaAndRange'));
  if (hasPr) {
    if (from <= 0 || to < from) fail('INVALID_ARGUMENT', t('analyze.rangeNeedsBothPr'));
    return { req: { kind: 'pr-number', from, to }, targetSha, baselineSha };
  }
  if (hasDate) {
    if (since === '' || until === '' || since === '\0' || until === '\0') {
      fail('INVALID_ARGUMENT', t('analyze.rangeNeedsBothDate'));
    }
    if (since > until) fail('INVALID_ARGUMENT', t('analyze.sinceAfterUntil'));
    return { req: { kind: 'completion-date', since, until }, targetSha, baselineSha };
  }
  return { req: { kind: 'none' }, targetSha, baselineSha };
}

// ---------------------------------------------------------------- git helpers

interface Merge {
  number: number;
  title: string;
  sha: string;
  parent: string;
  merged_at: string;
  date: string;
}

interface LogRow {
  sha: string;
  parents: string[];
  cdate: string;
  subject: string;
  body: string;
}

const localDate = (iso: string): string => {
  const d = new Date(iso);
  const p2 = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
};

/** First-parent history of `range`, newest first. */
function firstParentLog(src: string, range: string): LogRow[] {
  const r = git(['log', '--first-parent', '--format=%H%x1f%P%x1f%cI%x1f%s%x1f%b%x1e', range], src);
  if (r.code !== 0) return [];
  return r.out
    .join('\n')
    .split('\x1e')
    .map((c) => c.replace(/^\n+/, ''))
    .filter((c) => c.trim() !== '')
    .map((c) => {
      const [sha = '', parents = '', cdate = '', subject = '', ...body] = c.split('\x1f');
      return { sha, parents: parents.split(' ').filter(Boolean), cdate, subject, body: body.join('\x1f') };
    });
}

function branchMerges(src: string, range: string, adapter: PlatformAdapter): Merge[] {
  const out: Merge[] = [];
  for (const row of firstParentLog(src, range)) {
    const m = adapter.parseMergeSubject(row.subject, row.body);
    if (!m) continue;
    out.push({
      number: m.pr,
      title: protectText(m.title),
      sha: row.sha,
      parent: row.parents[0] ?? '',
      merged_at: row.cdate,
      date: localDate(row.cdate),
    });
  }
  return out;
}

const names = (src: string, args: string[]): string[] => git(['diff', '--name-only', ...args], src).out;

// ---------------------------------------------------------------- selection

interface Selection {
  kind: ScopeSelection['kind'];
  label: string;
  picked: Merge[];
  selected: number[];
  windowBase: string;
  prsNotMerged: string[];
  req: Request;
  preMerge: PreMerge | null;
}

type SelectionResult = Selection | { error: string };

function selectMerges(src: string, branch: string, req: Request, adapter: PlatformAdapter): Selection | null {
  if (req.kind === 'pr-number') {
    const all = branchMerges(src, `origin/${branch}`, adapter);
    const picked = all.filter((m) => m.number >= req.from && m.number <= req.to);
    const have = new Set(all.map((m) => m.number));
    const prsNotMerged: string[] = [];
    if (req.to - req.from < 500) for (let n = req.from; n <= req.to; n++) if (!have.has(n)) prsNotMerged.push(`PR${n}`);
    return {
      kind: 'pr-number',
      label: `PR${req.from}-PR${req.to}`,
      picked,
      selected: picked.map((m) => m.number),
      windowBase: picked[picked.length - 1]?.parent ?? '',
      prsNotMerged,
      req,
      preMerge: null,
    };
  }
  if (req.kind === 'completion-date') {
    const picked = branchMerges(src, `origin/${branch}`, adapter).filter((m) => m.date >= req.since && m.date <= req.until);
    return {
      kind: 'completion-date',
      label: `${req.since}..${req.until} (PR completion date, local time)`,
      picked,
      selected: picked.map((m) => m.number),
      windowBase: picked[picked.length - 1]?.parent ?? '',
      prsNotMerged: [],
      req,
      preMerge: null,
    };
  }
  return null;
}

function selectPreMerge(src: string, branch: string, pr: number, adapter: PlatformAdapter): SelectionResult {
  const p = adapter.fetchPreview(src, pr, branch);
  if ('error' in p) {
    return {
      error:
        p.error === 'PR_REF_UNAVAILABLE'
          ? reason('PR_REF_UNAVAILABLE', 'analyze.prRefUnavailable', { ref: adapter.previewRef(pr) })
          : reason('PR_TARGETS_OTHER_BRANCH', 'analyze.prTargetsOtherBranch', { pr, branch }),
    };
  }
  const info = git(['log', '-1', '--format=%P', p.sha], src).out[0] ?? '';
  const parents = info.split(' ').filter(Boolean);
  if (parents.length !== 2) return { error: reason('PR_REF_NOT_MERGE', 'analyze.prRefNotMerge', { ref: p.mergeRef }) };
  const base = parents[0]!;
  const branchHead = git(['rev-parse', `origin/${branch}`], src).out[0] ?? '';
  const title = protectText(git(['log', '-1', '--format=%s', p.headSha], src).out[0] ?? '');
  const preMerge: PreMerge = {
    pr: `PR${pr}`,
    merge_ref: p.mergeRef,
    merge_preview: p.sha,
    pr_head: p.headSha,
    source_branch: '',
    branch_head_at_fetch: branchHead,
    branch_moved: base !== branchHead,
  };
  return {
    kind: 'pull-request',
    label: `PR${pr} (not merged; ${p.mergeRef})`,
    picked: [{ number: pr, title, sha: p.sha, parent: base, merged_at: '', date: '' }],
    selected: [pr],
    windowBase: base,
    prsNotMerged: [],
    req: { kind: 'pull-request', pr },
    preMerge,
  };
}

// ---------------------------------------------------------------- scope history

interface ScopeRecord {
  run_id: string;
  project_id: string;
  mode: string;
  target_id: string | null;
  baseline_sha: string;
  target_sha: string;
  scope_hash: string;
  selection: ScopeSelection | null;
  prs: string[];
  unmapped_commits: string[];
  approved_by: string;
  note: string;
  confirmed_at: string;
}

const historyFile = (projectId: string): string => path.join(projectDir(projectId), 'scope-history.jsonl');

function readScopeHistory(projectId: string): ScopeRecord[] {
  let text = '';
  try {
    text = fs.readFileSync(historyFile(projectId), 'utf8');
  } catch {
    return [];
  }
  const out: ScopeRecord[] = [];
  for (const line of text.split(/\r?\n/).filter((l) => l.trim() !== '')) {
    try {
      out.push(JSON.parse(line) as ScopeRecord);
    } catch {
      /* skip a damaged line */
    }
  }
  return out;
}

interface Suggestion {
  last_confirmed: { run_id: string; prs: string[]; target_sha: string; confirmed_at: string };
  new_prs: string[];
  suggested_baseline_sha: string | null;
  suggested_from_pr: number | null;
  suggested_to_pr: number | null;
  text: string;
}

/** Continuation point from the last confirmed non-pre-merge scope; null when nothing was confirmed yet. */
function scopeSuggestion(src: string, branch: string, projectId: string, adapter: PlatformAdapter): Suggestion | null {
  const last = readScopeHistory(projectId)
    .filter((r) => r.selection?.kind !== 'pull-request')
    .pop();
  if (!last) return null;
  const lastConfirmed = { run_id: last.run_id, prs: last.prs, target_sha: last.target_sha, confirmed_at: last.confirmed_at };
  const short = String(last.target_sha).slice(0, 8);
  if (git(['merge-base', '--is-ancestor', last.target_sha, `origin/${branch}`], src).code !== 0) {
    return {
      last_confirmed: lastConfirmed,
      new_prs: [],
      suggested_baseline_sha: null,
      suggested_from_pr: null,
      suggested_to_pr: null,
      text: reason('LAST_SCOPE', 'analyze.lastScopeOffBranch', { short, branch }),
    };
  }
  const nums = branchMerges(src, `${last.target_sha}..origin/${branch}`, adapter)
    .map((m) => m.number)
    .sort((x, y) => x - y);
  const prsText = last.prs.join(',');
  if (nums.length === 0) {
    return {
      last_confirmed: lastConfirmed,
      new_prs: [],
      suggested_baseline_sha: last.target_sha,
      suggested_from_pr: null,
      suggested_to_pr: null,
      text: reason('LAST_SCOPE', 'analyze.lastScopeNone', { prs: prsText, short, confirmedAt: last.confirmed_at, branch }),
    };
  }
  const min = nums[0]!;
  const max = nums[nums.length - 1]!;
  return {
    last_confirmed: lastConfirmed,
    new_prs: nums.map((n) => `PR${n}`),
    suggested_baseline_sha: last.target_sha,
    suggested_from_pr: min,
    suggested_to_pr: max,
    text: reason('LAST_SCOPE', 'analyze.lastScopeNew', {
      prs: prsText,
      short,
      confirmedAt: last.confirmed_at,
      merged: nums.map((n) => `PR${n}`).join(','),
      baseline: last.target_sha,
      from: min,
      to: max,
    }),
  };
}

// ---------------------------------------------------------------- acquire

const blocked = (run: Run, status: 'BLOCKED' | 'NEED_USER', reasons: string[], extra: object = {}): Result => ({
  ...stopPhase(run, PHASE, status, reasons, 'acquire'),
  ...extra,
});

const prList = (prs: PrScope[]) =>
  prs.map((p) => ({ pr: p.pr, title: p.title, merged_at: p.merged_at, merge_commit: p.merge_commit.slice(0, 8), files: p.files.length }));

export const acquireCommand: CommandDef = {
  name: 'acquire',
  tier: 'system',
  options: {
    'run-id': { type: 'string' },
    'from-pr': { type: 'string' },
    'to-pr': { type: 'string' },
    since: { type: 'string' },
    until: { type: 'string' },
    'pull-request': { type: 'string' },
    'target-sha': { type: 'string' },
    'baseline-sha': { type: 'string' },
    'exclude-pr': { type: 'string', multiple: true },
  },
  run: async (a) => {
    const run = loadRun(reqToken(a, 'run-id'));
    assertNotTerminal(run);
    // Arguments are checked before the run changes state, so a typo leaves the run as it was.
    const { req, targetSha, baselineSha } = parseSelection(a);
    const excluded = excludedPrs(a);
    const task = run.task;
    const branch = task.source.branch;
    const adapter = adapterFor(run.project.platform);

    setRunState(run.dir, 'RUNNING', 'acquire', PHASE);
    // G0 is about the machine and the profile: a target, baseline or repo config locked by an earlier acquire must not make it stale.
    const unlocked = { ...task, target_sha: null, baseline_sha: null, scope_hash: null, repo_config_sha256: run.project.repo_config_sha256 };
    const g0 = gateValid({ ...run, task: unlocked }, 'G0');
    if (!g0.valid) return blocked(run, 'BLOCKED', [t('analyze.gateNotPassed', { gate: 'G0', reason: g0.reason })]);

    const src = path.join(run.dir, 'source');
    if (!fs.existsSync(path.join(src, '.git'))) {
      const c = git(['clone', '--branch', branch, '--single-branch', '--no-tags', task.source.repo_url, src]);
      if (c.code !== 0) return blocked(run, 'BLOCKED', [reason('SOURCE_UNAVAILABLE', 'analyze.gitCloneFailed', { detail: c.err })]);
    } else {
      // An existing clone is refreshed, so a re-acquire sees what was merged since the first one.
      const f = git(['fetch', '--no-tags', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], src);
      if (f.code !== 0) return blocked(run, 'BLOCKED', [reason('SOURCE_UNAVAILABLE', 'analyze.gitFetchFailed', { detail: f.err })]);
    }

    const preMerge = req.kind === 'pull-request';
    if (preMerge && task.mode !== 'prepare' && task.mode !== 'test') {
      return blocked(run, 'BLOCKED', [reason('PRE_MERGE_NOT_DELIVERABLE', 'analyze.preMergeNotDeliverable', { pr: req.pr })]);
    }
    const selection: Selection | null = (() => {
      if (req.kind === 'pull-request') return null;
      return selectMerges(src, branch, req, adapter);
    })();
    let sel = selection;
    if (req.kind === 'pull-request') {
      const r = selectPreMerge(src, branch, req.pr, adapter);
      if ('error' in r) return blocked(run, 'BLOCKED', [r.error]);
      sel = r;
    }

    const remoteHead = git(['rev-parse', `origin/${branch}`], src).out[0] ?? '';
    if (sel && sel.picked.length === 0) {
      return blocked(run, 'BLOCKED', [reason('EMPTY_SELECTION', 'analyze.emptySelection', { branch, label: sel.label })]);
    }
    const candidate = sel?.picked[0]?.sha || targetSha || task.target_sha || remoteHead;
    const resolved = git(['rev-parse', '--verify', `${candidate}^{commit}`], src).out[0];
    if (!resolved) return blocked(run, 'BLOCKED', [reason('TARGET_UNKNOWN', 'analyze.targetUnknown', { candidate, branch })]);
    const target = resolved;
    if (task.target_sha && task.target_sha !== target) {
      return blocked(run, 'BLOCKED', [reason('TARGET_CHANGED', 'analyze.targetChanged')]);
    }
    if (!preMerge && git(['merge-base', '--is-ancestor', target, `origin/${branch}`], src).code !== 0) {
      return blocked(run, 'BLOCKED', [reason('TARGET_NOT_ON_BRANCH', 'analyze.targetNotOnBranch', { target, branch })]);
    }
    const co = git(['checkout', '--detach', '--quiet', target], src);
    if (co.code !== 0) return blocked(run, 'BLOCKED', [reason('CHECKOUT_FAILED', 'analyze.checkoutFailed', { detail: co.err })]);
    if (git(['status', '--porcelain'], src).out.length > 0) {
      return blocked(run, 'BLOCKED', [reason('SOURCE_DIRTY', 'analyze.sourceDirty')]);
    }

    // ---- baseline (REF2 1.6)
    let baseline = '';
    let baselineSource = '';
    let afterSuperseded = false;
    if (task.deployment_target_id) {
      const tdir = path.join(deploymentsDir(), task.project_id, task.deployment_target_id);
      if (fs.existsSync(path.join(tdir, 'pending.json'))) {
        return blocked(run, 'BLOCKED', [reason('DEPLOYMENT_UNVERIFIED', 'analyze.deploymentUnverified')]);
      }
      afterSuperseded = lastHistoryEvent(task.project_id, task.deployment_target_id) === 'superseded';
      const cur = readJson<{ sha?: string }>(path.join(tdir, 'current.json'));
      if (cur?.sha) {
        baseline = cur.sha;
        baselineSource = `deployments/${task.deployment_target_id}/current.json`;
      }
    } else if (baselineSha) {
      baseline = baselineSha;
      baselineSource = 'person-provided (analysis only)';
    } else if (sel) {
      if (!sel.windowBase) {
        return blocked(run, 'BLOCKED', [reason('SELECTION_AT_ROOT', 'analyze.selectionAtRoot')]);
      }
      baseline = sel.windowBase;
      baselineSource = `parent of the first selected PR, ${sel.label} (analysis only)`;
    }
    if (!baseline) {
      const reasons = [reason('BASELINE_MISSING', 'analyze.baselineMissing', { projectId: task.project_id })];
      const suggestion = scopeSuggestion(src, branch, task.project_id, adapter);
      if (suggestion) reasons.push(suggestion.text);
      return blocked(run, 'NEED_USER', reasons, suggestion ? { suggestion } : {});
    }
    const resolvedBase = git(['rev-parse', '--verify', `${baseline}^{commit}`], src).out[0];
    if (!resolvedBase) {
      return blocked(run, 'BLOCKED', [reason('BASELINE_UNKNOWN', 'analyze.baselineUnknown', { baseline })]);
    }
    baseline = resolvedBase;
    if (git(['merge-base', '--is-ancestor', baseline, target], src).code !== 0) {
      return blocked(run, 'BLOCKED', [reason('BASELINE_NOT_ANCESTOR', 'analyze.baselineNotAncestor')]);
    }

    // ---- repo config as committed at the target
    let rules: RuleSet = [];
    let configSha = '';
    let configProblem: string | null = null;
    let repoConfig: RepoConfig | null = null;
    try {
      const loaded = loadRepoConfig(src, run.project.preset);
      repoConfig = loaded.config;
      rules = kindRules(loaded.config);
      configSha = loaded.sha256;
    } catch (e) {
      if (!(e instanceof ShipyardError) || !['REPO_CONFIG_INVALID', 'REPO_CONFIG_UNREADABLE'].includes(e.code)) throw e;
      configProblem = `${e.code}: ${e.message}`;
      configSha = e.code === 'REPO_CONFIG_INVALID' ? repoConfigSha(src) : '';
    }

    // ---- PR mapping (REF2 1.7)
    const prs: PrScope[] = [];
    const unmapped: UnmappedCommit[] = [];
    for (const row of firstParentLog(src, `${baseline}..${target}`)) {
      const p0 = row.parents[0];
      const files = p0 ? names(src, [p0, row.sha]) : [];
      if (preMerge && row.sha === target && row.parents.length >= 2) {
        const pick = sel!.picked[0]!;
        prs.push({
          pr: `PR${pick.number}`,
          number: pick.number,
          title: pick.title,
          merge_commit: row.sha,
          merged_at: null,
          pre_merge: true,
          commits: git(['rev-list', `${row.parents[0]}..${row.parents[1]}`], src).out,
          files,
        });
        continue;
      }
      const m = adapter.parseMergeSubject(row.subject, row.body);
      if (m) {
        prs.push({
          pr: `PR${m.pr}`,
          number: m.pr,
          title: protectText(m.title),
          merge_commit: row.sha,
          merged_at: row.cdate,
          commits: row.parents.length >= 2 ? git(['rev-list', `${row.parents[0]}..${row.sha}`], src).out : [row.sha],
          files,
        });
      } else {
        unmapped.push({ commit: row.sha, subject: protectText(row.subject), files });
      }
    }

    // ---- selection consistency (REF2 1.8)
    const inRange = new Set(prs.map((p) => p.number));
    const excludedPresent = excluded.filter((n) => inRange.has(n));
    let outside: string[] = [];
    let beforeBase: string[] = [];
    let selRecord: ScopeSelection | null = null;
    if (sel) {
      const chosen = new Set(sel.selected);
      outside = prs.filter((p) => !chosen.has(p.number)).map((p) => p.pr);
      beforeBase = sel.selected.filter((n) => !inRange.has(n)).map((n) => `PR${n}`);
      selRecord = {
        kind: sel.kind,
        label: sel.label,
        from_pr: sel.req.kind === 'pr-number' ? sel.req.from : null,
        to_pr: sel.req.kind === 'pr-number' ? sel.req.to : null,
        since: sel.req.kind === 'completion-date' ? sel.req.since : null,
        until: sel.req.kind === 'completion-date' ? sel.req.until : null,
        selected_prs: sel.selected.map((n) => `PR${n}`),
        outside_selection: outside,
        already_in_baseline: beforeBase,
        prs_not_merged: sel.prsNotMerged,
        pre_merge: sel.preMerge,
      };
    }

    // ---- delivery files and the lock on this target/baseline
    const deliveryFiles = [...names(src, [baseline, target])].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
    const hash = scopeHash(deliveryFiles, baseline, target);
    const record: SourceScope = {
      run_id: task.run_id,
      repo_url: task.source.repo_url,
      branch,
      target_sha: target,
      target_tree: git(['rev-parse', `${target}^{tree}`], src).out[0] ?? '',
      remote_head: remoteHead,
      baseline_sha: baseline,
      baseline_source: baselineSource,
      selection: selRecord,
      prs,
      unmapped_commits: unmapped,
      delivery_files: deliveryFiles.map((f) => ({ path: f, kind: classifyChange(f, rules) })),
      scope_hash: hash,
      acquired_at: now(),
    };
    writeJsonAtomic(path.join(run.dir, 'scope', 'source.json'), protectDeep(record));
    const prNames = prs.map((p) => p.pr);
    task.target_sha = target;
    task.baseline_sha = baseline;
    task.scope_hash = hash;
    task.delivery_scope = { prs: prNames, unmapped_commits: unmapped.length, files: deliveryFiles.length, commit_range: `${baseline}..${target}` };
    // The testing scope follows the latest successful mapping.
    task.testing_scope = { prs: prNames, unmapped_commits: unmapped.length, commit_range: `${baseline}..${target}` };
    if (configSha !== '') task.repo_config_sha256 = configSha;
    saveTask(run);

    // ---- G1
    const verdict = evaluateG1({
      excludedPresent,
      deliveryFileCount: deliveryFiles.length,
      outside,
      beforeBase,
      label: sel?.label ?? '',
      baseline,
      baselineSource,
      configChanged: configProblem === null && configSha !== run.project.repo_config_sha256,
      configProblem,
    });
    saveGate(run, 'G1', verdict.status, verdict.reasons, {
      target_sha: target,
      baseline_sha: baseline,
      prs: prs.length,
      unmapped: unmapped.length,
    });
    const list = prList(prs);
    if (verdict.status !== 'PASS') {
      return blocked(run, verdict.status, verdict.reasons, sel ? { selection: selRecord, pr_list: list } : {});
    }
    setPhaseStatus(run.dir, PHASE, 'PASS');
    const warnings: string[] = [];
    // Knowledge drift is reported here and judged by package; it never changes the acquire verdict.
    const knowledge = syncRun(run, repoConfig);
    if (knowledge.status === 'DRIFT') {
      warnings.push(
        reason('KNOWLEDGE_DRIFT', 'analyze.knowledgeDriftWarn', {
          categories: knowledge.categories.join(', '),
          paths: knowledge.changes.slice(0, 5).map((c) => c.path).join(', '),
        }),
      );
    }
    if (afterSuperseded) {
      warnings.push(reason('BASELINE_AFTER_SUPERSEDED', 'analyze.baselineAfterSuperseded', { target: task.deployment_target_id ?? '' }));
    }
    if (sel?.preMerge?.branch_moved) {
      warnings.push(
        reason('TARGET_BRANCH_MOVED', 'analyze.targetBranchMoved', { branch, mergeRef: sel.preMerge.merge_ref, baseline: baseline.slice(0, 8) }),
      );
    }
    let next = t('analyze.acquireNext', { runId: task.run_id });
    if (preMerge) {
      next += ` ${t('analyze.acquireNextPreMerge', { pr: req.pr, runId: task.run_id })}`;
    }
    return {
      command: 'acquire',
      status: 'PASS',
      target_sha: target,
      baseline_sha: baseline,
      baseline_source: baselineSource,
      prs: prNames,
      unmapped_commits: unmapped.length,
      files: deliveryFiles.length,
      selection: selRecord,
      pr_list: list,
      pre_merge: preMerge,
      pr_commits: preMerge ? (prs[0]?.commits.length ?? 0) : null,
      knowledge: { status: knowledge.status, categories: knowledge.categories },
      warnings,
      scope_confirmation: 'required',
      next,
    };
  },
};

// ---------------------------------------------------------------- confirm-scope

/** The scope confirmation is valid only for the exact scope hash and run fingerprint it was given for. */
export function scopeConfirmed(run: Run): boolean {
  const rec = confirmationValid(run, 'scope', SCOPE_FILES) as { scope_hash?: string } | null;
  return rec !== null && rec.scope_hash === run.task.scope_hash;
}

export const confirmScopeCommand: CommandDef = {
  name: 'confirm-scope',
  tier: 'general',
  options: { 'run-id': { type: 'string' }, 'approved-by': { type: 'string' }, reason: { type: 'string' } },
  run: async (a) => {
    const run = loadRun(reqToken(a, 'run-id'));
    assertNotTerminal(run);
    const by = optStr(a, 'approved-by');
    if (!by) fail('INVALID_ARGUMENT', t('analyze.approvedByRequired', { command: 'confirm-scope' }));
    const approvedBy = cleanApproverName(by);
    const g1 = gateValid(run, 'G1');
    if (!g1.valid) {
      return { command: 'confirm-scope', status: 'BLOCKED', reasons: [t('analyze.g1NotPassedAcquire', { reason: g1.reason })] };
    }
    const task = run.task;
    const source = readJson<SourceScope>(path.join(run.dir, 'scope', 'source.json'));
    if (!source) fail('RUN_NOT_FOUND', t('analyze.scopeFileMissing', { file: `${task.run_id}/scope/source.json` }));
    const prs = source.prs.map((p) => p.pr);
    const record: ScopeRecord = {
      run_id: task.run_id,
      project_id: task.project_id,
      mode: task.mode,
      target_id: task.deployment_target_id,
      baseline_sha: task.baseline_sha ?? '',
      target_sha: task.target_sha ?? '',
      scope_hash: task.scope_hash ?? '',
      selection: source.selection,
      prs,
      unmapped_commits: source.unmapped_commits.map((u) => u.commit.slice(0, 8)),
      approved_by: approvedBy,
      note: protectText(optStr(a, 'reason') ?? ''),
      confirmed_at: now(),
    };
    const { run_id: _r, approved_by: _a, ...extra } = record;
    recordConfirmation(run, 'scope', SCOPE_FILES, approvedBy, extra);
    fs.mkdirSync(projectDir(task.project_id), { recursive: true });
    fs.appendFileSync(historyFile(task.project_id), JSON.stringify(protectDeep(record)) + '\n', 'utf8');
    appendEvent(run.dir, 'scope-confirmed', { by: approvedBy, prs: prs.join(',') });
    return {
      command: 'confirm-scope',
      status: 'DONE',
      prs,
      unmapped_commits: record.unmapped_commits.length,
      baseline_sha: record.baseline_sha,
      target_sha: record.target_sha,
      next: t('analyze.confirmScopeNext'),
    };
  },
};

export const acquireCommands: CommandDef[] = [acquireCommand, confirmScopeCommand];
