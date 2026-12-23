import fs from 'node:fs';
import path from 'node:path';
import { changeKind, configEntries, configReads, kindRules } from '../analyze/changes.js';
import { checkPrFields, planMigrations } from '../analyze/pr-fields.js';
import { EMBEDDED_SQL_EXTENSIONS, scanRulePacks, type RulePackIssue } from '../analyze/rule-packs.js';
import { confirmationValid, gateValid, recordConfirmation } from '../core/gates.js';
import { git, gitBytes } from '../core/git.js';
import { cleanApproverName } from '../core/human.js';
import { protectDeep, protectText } from '../core/redact.js';
import { fail, type CommandDef, type Result } from '../core/result.js';
import { assertNotTerminal, loadRun, saveTask, type Run } from '../core/run.js';
import { setPhaseStatus, setRunState, stopPhase } from '../core/state.js';
import { appendEvent, readJson, writeJsonAtomic } from '../core/store.js';
import { reason, t as tr } from '../i18n/index.js';
import { adapterFor } from '../platform/index.js';
import { loadRepoConfig, PrFieldsConfig } from '../project/profile.js';
import { publishProjectDoc, renderChangeSummary, rulePackDetail } from '../run/render.js';
import { optStr, reqToken, scopeConfirmed, type SourceScope } from './acquire.js';
import type { PrDetailsFile } from './pr-details.js';

const PHASE = '02_analyze';
const ANALYSIS_JSON = 'scope/change-analysis.json';
const SUMMARY_MD = 'delivery/01_change-summary.md';
const ANALYSIS_FILES = [ANALYSIS_JSON, SUMMARY_MD];
const DEFAULT_SENSITIVE = '(^|/)(auth|security|payment|admin)/';
/** Modes that deliver something: a PR whose deployment fields do not match its diff blocks them. */
const DELIVERY_MODES = ['package', 'deploy', 'full'];
const RISK_ORDER: Record<string, number> = { pending: -1, low: 0, medium: 1, high: 2 };

const now = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
const ordinal = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sorted = (xs: Iterable<string>): string[] => [...xs].sort(ordinal);

interface ConfigRow {
  path: string;
  parse_failed: boolean;
  manual_review?: true;
  added?: string[];
  removed?: string[];
  changed?: string[];
}

/** Compares a config file at the baseline and at the target by key name; a value is only compared by hash and never kept. */
function compareConfig(src: string, baseline: string, target: string, file: string): ConfigRow {
  const show = (rev: string): string => {
    const r = git(['show', `${rev}:${file}`], src);
    return r.code === 0 ? r.out.join('\n') : '';
  };
  const before = configEntries(file, show(baseline));
  const after = configEntries(file, show(target));
  if (before === null || after === null) return { path: file, parse_failed: true, manual_review: true };
  return {
    path: file,
    parse_failed: false,
    added: sorted([...after.keys()].filter((k) => !before.has(k))),
    removed: sorted([...before.keys()].filter((k) => !after.has(k))),
    changed: sorted([...after.keys()].filter((k) => before.has(k) && before.get(k) !== after.get(k))),
  };
}

/** New config reads of the delivered files; empty without read patterns. Only key names and paths leave this function. */
function readsOf(src: string, baseline: string, target: string, paths: string[], patterns: string[]): { key: string; files: string[] }[] {
  if (patterns.length === 0) return [];
  const show = (rev: string, file: string): string => {
    const r = git(['show', `${rev}:${file}`], src);
    return r.code === 0 ? r.out.join('\n') : '';
  };
  return configReads({ files: paths.map((f) => ({ path: f, before: show(baseline, f), after: show(target, f) })), patterns }).map((r) => ({ ...r, key: protectText(r.key) }));
}

/** PR numbers already in the baseline (first-parent merges reachable from it). */
function deployedPrs(src: string, baseline: string, adapter: ReturnType<typeof adapterFor>): number[] {
  const r = git(['log', '--first-parent', '--format=%s%x1f%b%x1e', baseline], src);
  if (r.code !== 0) return [];
  const out: number[] = [];
  for (const rec of r.out.join('\n').split('\x1e')) {
    const [subject = '', body = ''] = rec.replace(/^\n+/, '').split('\x1f');
    const m = subject === '' ? null : adapter.parseMergeSubject(subject, body);
    if (m) out.push(m.pr);
  }
  return out;
}

export const analyzeCommand: CommandDef = {
  name: 'analyze',
  tier: 'system',
  options: { 'run-id': { type: 'string' } },
  run: async (a) => {
    const run = loadRun(reqToken(a, 'run-id'));
    assertNotTerminal(run);
    const t = run.task;
    setRunState(run.dir, 'RUNNING', 'analyze', PHASE);
    const g1 = gateValid(run, 'G1');
    if (!g1.valid) return stopPhase(run, PHASE, 'BLOCKED', [tr('analyze.gateNotPassed', { gate: 'G1', reason: g1.reason })], 'analyze');
    if (!scopeConfirmed(run)) {
      return stopPhase(
        run,
        PHASE,
        'NEED_USER',
        [reason('SCOPE_NOT_CONFIRMED', 'analyze.scopeNotConfirmed')],
        'analyze',
      );
    }
    const source = readJson<SourceScope>(path.join(run.dir, 'scope', 'source.json'));
    if (!source) fail('RUN_NOT_FOUND', tr('analyze.scopeFileMissing', { file: `${t.run_id}/scope/source.json` }));
    const src = path.join(run.dir, 'source');
    const baseline = t.baseline_sha ?? '';
    const target = t.target_sha ?? '';
    const { config } = loadRepoConfig(src, run.project.preset);
    const rules = kindRules(config);
    const adapter = adapterFor(run.project.platform);

    // ---- files by kind
    const files = source.delivery_files.map((f) => ({ path: f.path, kind: changeKind(f.path, rules) }));
    const kinds: Record<string, number> = {};
    for (const f of files) kinds[f.kind] = (kinds[f.kind] ?? 0) + 1;
    const existsAtTarget = (p: string): boolean => git(['cat-file', '-e', `${target}:${p}`], src).code === 0;
    const migrationFiles = files.filter((f) => f.kind === 'migration').map((f) => ({ path: f.path, deleted: !existsAtTarget(f.path) }));
    const configs = files.filter((f) => f.kind === 'config').map((f) => compareConfig(src, baseline, target, f.path));

    // ---- risk and depth
    const sensitiveRe = new RegExp(config.risk?.sensitive_path_regex ?? DEFAULT_SENSITIVE, 'i');
    const sensitive = files.map((f) => f.path).filter((p) => sensitiveRe.test(p));
    const high = migrationFiles.length > 0 || configs.length > 0 || sensitive.length > 0 || t.deployment_target_id !== null;
    const computed = high ? 'high' : files.some((f) => f.kind === 'code' || f.kind === 'dependency') ? 'medium' : 'low';
    const declared = t.risk;
    const risk = (RISK_ORDER[declared] ?? -1) >= RISK_ORDER[computed]! ? declared : computed;
    const depth = risk === 'high' ? 'full' : t.test_depth;

    // ---- PR descriptions, gaps and the deployment-field check
    const details = readJson<PrDetailsFile>(path.join(run.dir, 'scope', 'pr-details.json'));
    // Gaps and human actions are stored and shown in document 01, so they use the run's locale.
    const loc = t.locale ?? 'en';
    const gaps: string[] = [];
    if (!details) gaps.push(tr('analyze.gapNoDetails', undefined, loc));
    else {
      for (const p of details.missing_prs) gaps.push(tr('analyze.gapMissing', { pr: p }, loc));
      for (const p of details.prs_without_description) gaps.push(tr('analyze.gapEmpty', { pr: p }, loc));
    }
    const diffFiles: Record<number, string[]> = {};
    for (const p of source.prs) diffFiles[p.number] = p.files.filter((f) => changeKind(f, rules) === 'migration' && existsAtTarget(f));
    const prCfg = config.pr_fields ?? PrFieldsConfig.parse({});
    const liveMigrations = migrationFiles.filter((m) => !m.deleted).map((m) => m.path);
    const { plan, order } = planMigrations({
      prs: source.prs,
      details: details?.prs ?? [],
      diffFiles,
      files: liveMigrations,
      cfg: prCfg,
      kinds: rules,
      scheduleDirs: config.migrations?.schedule_dirs ?? [],
    });
    const migrations = migrationFiles.map((m) => {
      const e = plan[m.path];
      if (!e) return m;
      return { ...m, role: e.role, role_source: e.source, timing: e.timing, order_num: e.order_num, order_label: e.order_label, timing_text: e.timing_text };
    });
    // New config reads: keys the target code reads and the baseline code did not. Key names and paths only.
    const reads = readsOf(src, baseline, target, source.delivery_files.map((f) => f.path), config.config_read_patterns ?? []);
    const prIssues = checkPrFields({
      prs: source.prs,
      details: details?.prs ?? [],
      diffFiles,
      cfg: prCfg,
      configReads: reads,
      kinds: rules,
      deployed: deployedPrs(src, baseline, adapter),
      unmapped: source.unmapped_commits,
    });

    // Rule packs (warn only): changed SQL files, migration files and embedded SQL, read as committed bytes at the target.
    const packs = config.migrations?.rule_packs ?? [];
    let rulePackIssues: RulePackIssue[] | undefined;
    if (packs.length > 0) {
      const sqlPaths = new Set(files.filter((f) => f.kind === 'migration').map((f) => f.path));
      const isCandidate = (p: string): boolean => {
        const ext = p.slice(p.lastIndexOf('.')).toLowerCase();
        return sqlPaths.has(p) || ext === '.sql' || EMBEDDED_SQL_EXTENSIONS.includes(ext);
      };
      const candidates: { path: string; bytes: Buffer }[] = [];
      for (const f of files) {
        if (!isCandidate(f.path)) continue;
        const bytes = gitBytes(src, ['cat-file', 'blob', `${target}:${f.path}`]);
        if (bytes !== null) candidates.push({ path: f.path, bytes });
      }
      rulePackIssues = scanRulePacks(packs, candidates, sqlPaths);
    }

    const humanActions: string[] = [];
    if (migrations.length > 0) {
      humanActions.push(tr('analyze.actionMigrations', undefined, loc));
    }
    if (configs.length > 0) {
      humanActions.push(tr('analyze.actionConfig', undefined, loc));
    }

    if (order.collisions.length > 0) {
      humanActions.push(`MIGRATION_ORDER_AMBIGUOUS: ${tr('analyze.migrationOrderAmbiguous', { list: order.collisions.join('; ') }, loc)}`);
    }
    if (order.by_name.length > 0) {
      humanActions.push(`MIGRATION_ORDER_BY_NAME: ${tr('analyze.migrationOrderByName', { list: order.by_name.join('; ') }, loc)}`);
    }
    if (rulePackIssues && rulePackIssues.length > 0) {
      const list = rulePackIssues.map((i) => `${i.path} (${rulePackDetail(i, loc)})`).join('; ');
      humanActions.push(`SQL_RULE_PACK: ${tr('analyze.actionRulePack', { count: rulePackIssues.length, list }, loc)}`);
    }

    const analysis = {
      run_id: t.run_id,
      kinds,
      migrations,
      migration_order: order,
      config_reads: reads,
      configs,
      sensitive_paths: sensitive,
      risk_declared: declared,
      risk_computed: computed,
      risk,
      test_depth: depth,
      human_actions: humanActions,
      requirement_gaps: gaps,
      pr_field_issues: prIssues,
      ...(rulePackIssues ? { rule_pack_issues: rulePackIssues } : {}),
      analyzed_at: now(),
    };
    // Written even when the check below blocks, so the person can see what was found.
    writeJsonAtomic(path.join(run.dir, ...ANALYSIS_JSON.split('/')), protectDeep(analysis));
    appendEvent(run.dir, 'analyzed', { risk, depth, pr_field_issues: prIssues.length });

    if (prIssues.length > 0 && DELIVERY_MODES.includes(t.mode)) {
      const reasons = [reason('PR_FIELDS_INVALID', 'analyze.prFieldsInvalid'), ...prIssues];
      return { ...stopPhase(run, PHASE, 'BLOCKED', reasons, 'analyze'), pr_field_issues: prIssues };
    }

    t.risk = risk;
    t.test_depth = depth as 'light' | 'full';
    t.db_change = migrations.length > 0;
    t.config_change = configs.length > 0;
    t.human_actions = humanActions;
    saveTask(run);

    const prKinds = (paths: string[]): string[] => sorted(new Set(paths.map((f) => changeKind(f, rules))));
    const have = new Set((details?.prs ?? []).map((d) => d.pr));
    const summary = renderChangeSummary({
      project: t.project_id,
      runId: t.run_id,
      baseline,
      baselineSource: source.baseline_source,
      target,
      risk,
      depth,
      generated: now(),
      locale: loc,
      prs: source.prs.map((p) => ({ pr: p.pr, title: p.title, files: p.files.length, kinds: prKinds(p.files), detailsImported: have.has(p.pr) })),
      unmapped: source.unmapped_commits.map((u) => ({ commit: u.commit, subject: u.subject, files: u.files.length, kinds: prKinds(u.files) })),
      migrations,
      configs,
      gaps,
      humanActions,
      rulePackIssues,
    });
    const summaryFile = path.join(run.dir, ...SUMMARY_MD.split('/'));
    writeText(summaryFile, protectText(summary));
    publishProjectDoc(run, SUMMARY_MD);

    setPhaseStatus(run.dir, PHASE, 'PASS', `risk=${risk} depth=${depth}`);
    if (t.mode === 'prepare') setRunState(run.dir, 'PREPARED', tr('analyze.analysisDone'), PHASE);
    const result: Result = {
      command: 'analyze',
      status: 'PASS',
      risk,
      risk_upgraded: risk !== declared,
      test_depth: depth,
      migration_files: migrations.length,
      config_files: configs.length,
      requirement_gaps: gaps,
      human_actions: humanActions,
      pr_field_issues: prIssues,
      summary: SUMMARY_MD,
      next: tr('analyze.analyzeNext', { runId: t.run_id }),
    };
    return result;
  },
};

function writeText(p: string, text: string): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text, 'utf8');
}

/** The analysis confirmation is valid only for the exact analysis and summary files and run fingerprint it was given for. */
export function analysisConfirmed(run: Run): boolean {
  return confirmationValid(run, 'analysis', ANALYSIS_FILES) !== null;
}

export const confirmAnalysisCommand: CommandDef = {
  name: 'confirm-analysis',
  tier: 'general',
  options: { 'run-id': { type: 'string' }, 'approved-by': { type: 'string' }, reason: { type: 'string' } },
  run: async (a) => {
    const run = loadRun(reqToken(a, 'run-id'));
    assertNotTerminal(run);
    const by = optStr(a, 'approved-by');
    if (!by) fail('INVALID_ARGUMENT', tr('analyze.approvedByRequired', { command: 'confirm-analysis' }));
    const approvedBy = cleanApproverName(by);
    if (run.state.phases[PHASE]?.status !== 'PASS') {
      return {
        command: 'confirm-analysis',
        status: 'BLOCKED',
        reasons: [reason('ANALYSIS_NOT_PASSED', 'analyze.analysisNotPassed')],
      };
    }
    recordConfirmation(run, 'analysis', ANALYSIS_FILES, approvedBy, { note: protectText(optStr(a, 'reason') ?? ''), confirmed_at: now() });
    appendEvent(run.dir, 'analysis-confirmed', { by: approvedBy });
    return {
      command: 'confirm-analysis',
      status: 'DONE',
      summary: SUMMARY_MD,
      next: tr('analyze.confirmAnalysisNext'),
    };
  },
};

export const analyzeCommands: CommandDef[] = [analyzeCommand, confirmAnalysisCommand];
