import fs from 'node:fs';
import path from 'node:path';
import type { MigrationOrder } from '../analyze/pr-fields.js';
import { gateValid, markGateStale, saveGate } from '../core/gates.js';
import { assertSafeToken, protectText } from '../core/redact.js';
import { fail, ShipyardError, type Args, type CommandDef, type Result } from '../core/result.js';
import { assertNotTerminal, loadRun, runPlan, type Run } from '../core/run.js';
import { setPhaseStatus, setRunState, stopPhase } from '../core/state.js';
import { appendEvent, deploymentsDir, readJson, writeJsonAtomic } from '../core/store.js';
import { sha256File } from '../core/hash.js';
import { migrationOrderSha } from '../deploy/approval-binding.js';
import { approvalName, approvalValid } from '../deploy/approvals.js';
import { deliveryDir, deliveryFingerprint, writeDelivery, type WriteDeliveryResult } from '../deploy/delivery.js';
import type { DeliveryDocInput } from '../deploy/docs.js';
import { readPending } from '../deploy/records.js';
import { scriptExt } from '../deploy/scripts.js';
import { renderRecoveryRunPlan, rollbackChecklistTemplate } from '../deploy/docs.js';
import { baselineReason, pendingReason, reservedReason, reserveTarget, targetDir } from '../deploy/reservation.js';
import { reviewPath, reviewValid, type ReviewRecord } from '../deploy/review.js';
import { findTarget, findUnknown, runbookDir, runbookState, type Runbook, type RunbookStep } from '../deploy/runbook.js';
import { currentLocale, reason, t, type Locale, type MessageKey } from '../i18n/index.js';
import { readManifest } from '../package/verify.js';
import { isConfirmed, loadKnowledge } from '../project/knowledge.js';
import { loadProfile, PrFieldsConfig } from '../project/profile.js';
import { getReadiness } from '../project/readiness.js';
import { publishProjectDoc } from '../run/render.js';
import { reqToken } from './acquire.js';
import { analysisConfirmed } from './analyze.js';
import { configOf } from './package.js';
import { acceptanceFor } from './smoke-plan.js';

function token(a: Args, name: string): string {
  const v = a[name];
  if (typeof v !== 'string' || !v) fail('INVALID_ARGUMENT', t('core.argRequired', { name }));
  assertSafeToken(v, `--${name}`);
  return v;
}

const stamp = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[-:TZ]/g, '');

const unknownStep = (id: string): RunbookStep => ({ id, action: 'UNKNOWN', run: 'UNKNOWN', expected: 'UNKNOWN', stop_if: 'UNKNOWN' });

export const runbookDraftCommand: CommandDef = {
  name: 'runbook-draft',
  tier: 'system',
  options: { 'project-id': { type: 'string' }, 'target-id': { type: 'string' } },
  run: async (a) => {
    const projectId = token(a, 'project-id');
    const targetId = token(a, 'target-id');
    const profile = loadProfile(projectId);
    if (!profile) fail('PROFILE_NOT_FOUND', t('deploy.profileMissing', { id: projectId }));
    if (profile.status !== 'APPROVED') {
      return {
        command: 'runbook-draft',
        status: 'BLOCKED',
        reasons: [reason('PROFILE_NOT_APPROVED', 'deploy.profileNotApproved', { status: profile.status })],
      };
    }
    const target = findTarget(profile, targetId);
    if (!target) {
      return {
        command: 'runbook-draft',
        status: 'BLOCKED',
        reasons: [reason('UNKNOWN_TARGET', 'deploy.unknownTarget', { target: targetId })],
      };
    }
    const knowledge = loadKnowledge(projectId);
    const hasMigration = isConfirmed(knowledge) && Object.values(knowledge.files).some((e) => e.category === 'db-migration');

    const file = runbookState(projectId, targetId).path;
    fs.mkdirSync(runbookDir(projectId), { recursive: true });
    let backup: string | null = null;
    if (fs.existsSync(file)) {
      backup = path.join(runbookDir(projectId), `${targetId}.${stamp()}.bak.json`);
      fs.copyFileSync(file, backup);
    }
    const draft: Runbook = {
      schema_version: '1.0',
      project_id: projectId,
      target_id: targetId,
      os: target.os,
      status: 'DRAFT',
      backup_items: hasMigration ? ['program', 'config', 'database'] : ['program', 'config'],
      migration_command: hasMigration ? 'UNKNOWN' : null,
      sections: {
        backup: [unknownStep('backup-1')],
        deploy: [unknownStep('deploy-1')],
        verify: [unknownStep('verify-1')],
        rollback: [unknownStep('rollback-1')],
      },
      rehearsal: [],
    };
    writeJsonAtomic(file, draft);
    return {
      command: 'runbook-draft',
      status: 'NEED_USER',
      project_id: projectId,
      target_id: targetId,
      runbook_path: file,
      ...(backup ? { previous_runbook: backup } : {}),
      unknown_fields: findUnknown(draft),
      needs: [t('deploy.fillUnknown', { path: file, id: projectId, target: targetId })],
    };
  },
};

const PHASE = '06_deploy_prepare';
/** Run documents 01 and 02 already live in `<run>/delivery/`; the delivery copied them from there. */
const RUN_DOCS = ['01_change-summary.md', '02_smoke-steps.md'];

interface ChangeAnalysis {
  migration_order?: Partial<MigrationOrder>;
  pr_field_issues?: string[];
  configs?: { path: string; parse_failed?: boolean; added?: string[]; removed?: string[]; changed?: string[] }[];
  rule_pack_issues?: unknown;
}

/**
 * One immediate verify item per file the rule pack flagged (id `sql2014-<n>`). An older or hand-edited analysis
 * may hold entries without a string `path` or a `rules` array; those are ignored.
 */
function rulePackItems(a: ChangeAnalysis, locale: Locale = currentLocale()): { id: string; phase: 'immediate'; how: string }[] {
  const raw = Array.isArray(a.rule_pack_issues) ? (a.rule_pack_issues as unknown[]) : [];
  const issues = raw.filter(
    (x): x is { path: string; rules: unknown[]; skipped?: unknown } =>
      typeof x === 'object' && x !== null && typeof (x as { path?: unknown }).path === 'string' && Array.isArray((x as { rules?: unknown }).rules),
  );
  return issues.map((i, n) => ({
    id: `sql2014-${n + 1}`,
    phase: 'immediate',
    how:
      typeof i.skipped === 'string'
        ? t('deploy.checkRulePackSkipped', { path: i.path }, locale)
        : t('deploy.checkRulePack', { path: i.path, rules: i.rules.map(String).join(', ') }, locale),
  }));
}

/** The migration order of the analysis with every list present (an older or empty analysis has none). */
function orderOf(a: ChangeAnalysis): MigrationOrder {
  const o = a.migration_order ?? {};
  return { files: o.files ?? [], rollback: o.rollback ?? [], skipped: o.skipped ?? [], by_name: o.by_name ?? [], collisions: o.collisions ?? [] };
}

/** A sql-timing or sql-order approval counts only for this run, this action and the current migration order. */
const sqlApproval = (run: Run, action: 'sql-timing' | 'sql-order'): string[] => {
  const file = `${action}-any.json`;
  return approvalValid(run, file, (rec) =>
    rec.run_id === run.task.run_id && rec.action === action && rec.migration_order_sha256 === migrationOrderSha(run) ? [] : [`${approvalName(file)}_STALE`],
  );
};

/** Copies the top-level documents of the delivery next to the other run documents and publishes them as project docs. */
function publishDeliveryDocs(run: Run, dir: string): string[] {
  const out: string[] = [];
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.md')).sort()) {
    const rel = `delivery/${name}`;
    if (!RUN_DOCS.includes(name)) {
      // The run is already READY_FOR_DEPLOYMENT; a copy error is logged and never turns that into an ERROR.
      try {
        fs.mkdirSync(path.join(run.dir, 'delivery'), { recursive: true });
        fs.copyFileSync(path.join(dir, name), path.join(run.dir, 'delivery', name));
      } catch (e) {
        appendEvent(run.dir, 'project-doc', { file: name, result: `skipped: ${protectText((e as Error).message)}` });
        continue;
      }
    }
    if (publishProjectDoc(run, rel) !== '') out.push(name);
  }
  return out;
}

/**
 * `deploy-prep`: after G4, builds the delivery folder for the manual deploy and records G5 on it.
 * Checks run in a fixed order; the first that fails stops phase 06 with its reasons.
 */
export const deployPrepCommand: CommandDef = {
  name: 'deploy-prep',
  tier: 'system',
  options: { 'run-id': { type: 'string' } },
  run: async (a) => {
    const run = loadRun(reqToken(a, 'run-id'));
    assertNotTerminal(run);
    // A run whose plan ends before delivery keeps its state; nothing of phase 06 is recorded.
    if (!runPlan(run).includes(PHASE)) {
      return { command: 'deploy-prep', status: 'BLOCKED', reasons: [reason('PHASE_NOT_IN_PLAN', 'deploy.prepPhaseNotInPlan', { mode: run.task.mode })] };
    }
    setRunState(run.dir, 'RUNNING', 'deploy-prep', PHASE);
    const stop = (status: 'NEED_USER' | 'BLOCKED', reasons: string[]): Result => stopPhase(run, PHASE, status, reasons, 'deploy-prep');
    const runId = run.task.run_id;
    const projectId = run.task.project_id;

    // 1. target
    const targetId = run.task.deployment_target_id;
    if (!targetId) return stop('BLOCKED', [reason('NO_TARGET', 'deploy.prepNoTarget')]);
    const target = findTarget(run.project, targetId);
    if (!target) return stop('BLOCKED', [reason('UNKNOWN_TARGET', 'deploy.unknownTarget', { target: targetId })]);

    // 2. G4 still holds for the package on disk
    const g4 = gateValid(run, 'G4');
    if (!g4.valid) return stop('BLOCKED', [t('analyze.gateNotPassed', { gate: 'G4', reason: g4.reason })]);

    // 3. the target: no open deployment, no other run's reservation, still at this run's baseline
    const blocked = pendingReason(projectId, targetId) ?? reservedReason(projectId, targetId, runId) ?? baselineReason(projectId, targetId, run);
    if (blocked !== null) return stop('BLOCKED', [blocked]);

    // 4. readiness
    const ready = getReadiness(projectId, run.task.mode);
    if (ready.block.length > 0) return stop('BLOCKED', ready.block);
    if (ready.need.length > 0) return stop('NEED_USER', ready.need);

    // 5. a confirmed runbook that can run the migrations (Decision 4)
    const rb = runbookState(projectId, targetId);
    if (!rb.exists) return stop('NEED_USER', [reason('RUNBOOK_MISSING', 'deploy.prepRunbookMissing', { target: targetId, id: projectId })]);
    if (!rb.confirmed || rb.runbook === null) {
      return stop('NEED_USER', [reason('RUNBOOK_NOT_CONFIRMED', 'deploy.prepRunbookNotConfirmed', { target: targetId, id: projectId })]);
    }
    const runbook = rb.runbook;
    const analysis = readJson<ChangeAnalysis>(path.join(run.dir, 'scope', 'change-analysis.json')) ?? {};
    const order = orderOf(analysis);
    const toRun = order.files.length + order.rollback.length;
    if (toRun > 0 && (runbook.migration_command ?? '').trim() === '') {
      return stop('BLOCKED', [reason('RUNBOOK_NO_MIGRATION_COMMAND', 'deploy.prepNoMigrationCommand', { count: toRun, target: targetId })]);
    }
    // A batch runs the command once per file; without {{file}} it would run the same command every time.
    if (toRun > 0 && !(runbook.migration_command ?? '').includes('{{file}}')) {
      return stop('BLOCKED', [reason('RUNBOOK_MIGRATION_NO_FILE', 'deploy.prepMigrationNoFile', { count: toRun, target: targetId, id: projectId })]);
    }

    // 6. rehearsed (any run), or a person accepted it unrehearsed for this run and runbook hash
    const rehearsed = rb.rehearsed && runbook.rehearsal.length > 0;
    if (!rehearsed) {
      const file = `unrehearsed-${targetId}.json`;
      const bad = approvalValid(run, file, (rec) =>
        rec.run_id === runId && rec.target_id === targetId && rec.runbook_sha256 === rb.sha256 ? [] : [`${approvalName(file)}_STALE`],
      );
      if (bad.length > 0) return stop('NEED_USER', [reason('RUNBOOK_NOT_REHEARSED', 'deploy.prepNotRehearsed', { target: targetId, runId }), ...bad]);
    }

    // 7. PR deployment fields
    const issues = analysis.pr_field_issues ?? [];
    if (issues.length > 0) return stop('BLOCKED', [reason('PR_FIELDS_INVALID', 'analyze.prFieldsInvalid'), ...issues]);

    // 8. SQL after the switch and an unclear migration order need a person's formal approval
    const sqlNeeds: string[] = [];
    const after = order.files.filter((f) => f.group === 'after');
    const timingBad = after.length > 0 ? sqlApproval(run, 'sql-timing') : [];
    if (timingBad.length > 0) {
      sqlNeeds.push(reason('SQL_AFTER_SWITCH_NOT_APPROVED', 'deploy.prepSqlAfter', { count: after.length, runId }), ...timingBad);
    }
    const orderBad = order.collisions.length > 0 || order.by_name.length > 0 ? sqlApproval(run, 'sql-order') : [];
    if (orderBad.length > 0) {
      if (order.collisions.length > 0) {
        const detail = t('analyze.migrationOrderAmbiguous', { list: order.collisions.join('; ') });
        sqlNeeds.push(reason('MIGRATION_ORDER_AMBIGUOUS', 'deploy.prepSqlOrder', { detail, runId }));
      }
      if (order.by_name.length > 0) {
        const detail = t('analyze.migrationOrderByName', { list: order.by_name.join('; ') });
        sqlNeeds.push(reason('MIGRATION_ORDER_BY_NAME', 'deploy.prepSqlOrder', { detail, runId }));
      }
      sqlNeeds.push(...orderBad);
    }
    if (sqlNeeds.length > 0) return stop('NEED_USER', sqlNeeds);

    // 9. the analysis a person confirmed is still the one on disk
    if (!analysisConfirmed(run)) return stop('NEED_USER', [reason('ANALYSIS_NOT_CONFIRMED', 'package.analysisNotConfirmed')]);

    // 10. write the delivery and judge it
    const cfg = configOf(run);
    if ('reason' in cfg) return stop('BLOCKED', [cfg.reason]);
    const packageFingerprint = readManifest(run)?.fingerprint ?? '';
    const acceptance = acceptanceFor(run, cfg.config.pr_fields ?? PrFieldsConfig.parse({}));
    // writeDelivery fills scripts, batches, rollback count, package fingerprint, runbook and rehearsed itself.
    const docs: DeliveryDocInput = {
      locale: currentLocale(),
      project: projectId,
      runId,
      targetId,
      targetLabel: target.label ?? targetId,
      baselineShort: (run.task.baseline_sha ?? '').slice(0, 8),
      targetShort: (run.task.target_sha ?? '').slice(0, 8),
      prs: (run.task.delivery_scope?.prs ?? []).map(String),
      acceptance: Object.fromEntries(acceptance.map((x) => [x.pr, x.rows])),
      runbook,
      rehearsed,
      scripts: [],
      migrationBatches: [],
      rollbackCount: 0,
      // Key names only. A file that could not be parsed has no key lists; 03 tells the engineer to check it by hand.
      configKeys: (analysis.configs ?? []).map((c) => ({
        path: c.path,
        added: c.added ?? [],
        removed: c.removed ?? [],
        changed: c.changed ?? [],
        manual: c.parse_failed === true,
      })),
      packageFingerprint,
    };
    let w: WriteDeliveryResult;
    try {
      w = writeDelivery(run, { runbook, rehearsed, os: target.os, order, docs, checklistExtra: [...(cfg.config.delivery?.checklist ?? []), ...rulePackItems(analysis)] });
    } catch (e) {
      if (e instanceof ShipyardError) return stop('BLOCKED', [`${e.code}: ${e.message}`]);
      throw e;
    }
    saveGate(run, 'G5', 'PASS', [], {
      delivery: w.dir,
      delivery_fingerprint: w.fingerprint,
      package_fingerprint: packageFingerprint,
      runbook_sha256: rb.sha256,
      backup_items: runbook.backup_items,
    });
    // A FINAL judged an earlier delivery; it no longer says anything about this one.
    markGateStale(run, 'FINAL', reason('DELIVERY_REPLACED', 'deploy.prepFinalStale'));
    setPhaseStatus(run.dir, PHASE, 'PASS', t('deploy.prepDone'));
    setRunState(run.dir, 'READY_FOR_DEPLOYMENT', t('deploy.prepDone'), PHASE);
    const published = publishDeliveryDocs(run, w.dir);
    appendEvent(run.dir, 'delivery-prepared', { fingerprint: w.fingerprint, superseded: w.superseded ?? '', published: published.join(',') });
    return {
      command: 'deploy-prep',
      status: 'PASS',
      delivery: w.dir,
      delivery_fingerprint: w.fingerprint,
      state: 'READY_FOR_DEPLOYMENT',
      scripts: w.scripts,
      migration_files: w.migrationFiles,
      rollback_files: w.rollbackFiles,
      rehearsed,
      needs: [
        t('deploy.needBackup', { runId, target: targetId }),
        t('deploy.needReview', { runId, delivery: w.dir }),
        t('deploy.needApproval', { runId, target: targetId }),
        t('deploy.needFinal', { runId }),
      ],
    };
  },
};

export const recordReviewCommand: CommandDef = {
  name: 'record-review',
  tier: 'general',
  options: {
    'run-id': { type: 'string' },
    gate: { type: 'string' },
    result: { type: 'string' },
    'approved-by': { type: 'string' },
    path: { type: 'string' },
  },
  run: async (a) => {
    const run = loadRun(reqToken(a, 'run-id'));
    assertNotTerminal(run);
    const gate = a.gate;
    if (gate !== 'release' && gate !== 'final') fail('INVALID_ARGUMENT', t('deploy.reviewGateInvalid'));
    const result = a.result;
    if (result !== 'pass' && result !== 'fail') fail('INVALID_ARGUMENT', t('deploy.reviewResultInvalid'));
    const reviewer = token(a, 'approved-by');

    // The release review judges the delivery of a run that is waiting for deployment; an earlier G5 can stay valid after a later stop.
    // The final review judges the verification checklist of a VERIFIED run.
    let bind = '';
    if (gate === 'final') {
      const target = run.task.deployment_target_id;
      const sha = target ? readPending(run.task.project_id, target)?.checklist_sha256 : undefined;
      if (run.state.status !== 'VERIFIED' || !sha) {
        const why = run.state.status !== 'VERIFIED' ? t('deploy.reviewFinalStateNot', { status: run.state.status }) : t('deploy.reviewNoChecklist');
        return { command: 'record-review', status: 'BLOCKED', reasons: [reason('REVIEW_TOO_EARLY', 'deploy.reviewFinalTooEarly', { why })] };
      }
      bind = sha;
    } else {
      const g5 = gateValid(run, 'G5');
      if (run.state.status !== 'READY_FOR_DEPLOYMENT' || !g5.valid) {
        const why = run.state.status !== 'READY_FOR_DEPLOYMENT' ? t('deploy.reviewStateNot', { status: run.state.status }) : g5.reason;
        return { command: 'record-review', status: 'BLOCKED', reasons: [reason('REVIEW_TOO_EARLY', 'deploy.reviewTooEarly', { why })] };
      }
    }

    let findings: string[] = [];
    if (typeof a.path === 'string' && a.path) {
      let v: { verdict?: unknown; findings?: unknown };
      try {
        v = JSON.parse(fs.readFileSync(a.path, 'utf8'));
      } catch {
        fail('INVALID_ARGUMENT', t('deploy.reviewVerdictUnreadable', { path: a.path }));
      }
      if (typeof v !== 'object' || v === null || Array.isArray(v)) fail('INVALID_ARGUMENT', t('deploy.reviewVerdictUnreadable', { path: a.path }));
      if (typeof v.verdict === 'string' && v.verdict.toLowerCase() !== result) {
        return { command: 'record-review', status: 'BLOCKED', reasons: [reason('REVIEW_VERDICT_MISMATCH', 'deploy.reviewMismatch', { file: v.verdict, given: result })] };
      }
      if (Array.isArray(v.findings)) findings = v.findings.filter((f): f is string => typeof f === 'string').map(protectText);
    }

    if (gate === 'release') {
      const fp = deliveryFingerprint(deliveryDir(run));
      if (!fp) return { command: 'record-review', status: 'BLOCKED', reasons: [reason('REVIEW_TOO_EARLY', 'deploy.reviewTooEarly', { why: t('deploy.reviewNoDelivery') })] };
      bind = fp.fingerprint;
    }
    const rec: ReviewRecord = {
      run_id: run.task.run_id,
      gate,
      verdict: result === 'pass' ? 'PASS' : 'FAIL',
      reviewer,
      bound_to: bind,
      findings,
      reviewed_at: new Date().toISOString(),
    };
    writeJsonAtomic(reviewPath(run, gate), rec);
    appendEvent(run.dir, 'review-recorded', { gate, verdict: rec.verdict, reviewer });
    return {
      command: 'record-review',
      status: 'PASS',
      gate,
      verdict: rec.verdict,
      bound_to: rec.bound_to,
      findings: rec.findings,
      needs: result !== 'pass' ? [] : gate === 'release' ? [t('deploy.needApproval', { runId: run.task.run_id, target: run.task.deployment_target_id ?? '?' })] : [t('deploy.needFinalize', { runId: run.task.run_id })],
    };
  },
};

/**
 * Required backup items come from the runbook G5 was built on, never from the runbook file as it is now.
 * A runbook that is missing, unconfirmed or different from G5's, or a G5 without these fields, fails closed.
 */
function backupReasons(run: Run, targetId: string): string[] {
  const out: string[] = [];
  const state = runbookState(run.task.project_id, targetId);
  const detail = readJson<{ detail?: { runbook_sha256?: unknown; backup_items?: unknown } }>(path.join(run.dir, 'evidence', 'gates', 'G5.json'))?.detail;
  const recordedSha = typeof detail?.runbook_sha256 === 'string' ? detail.runbook_sha256 : '';
  const recordedItems = Array.isArray(detail?.backup_items) ? detail.backup_items.filter((x): x is string => typeof x === 'string') : [];
  if (!state.exists) out.push(reason('RUNBOOK_MISSING', 'deploy.prepRunbookMissing', { target: targetId, id: run.task.project_id }));
  else if (!state.confirmed || recordedSha === '' || state.sha256 !== recordedSha) out.push(reason('RUNBOOK_CHANGED', 'deploy.finalRunbookChanged', { target: targetId }));
  const required = recordedItems;
  const bad = approvalValid(run, `backup-${targetId}.json`, (rec) => {
    if (rec.run_id !== run.task.run_id || rec.target_id !== targetId) return ['BACKUP_MISSING'];
    if (rec.restorable !== 'yes') out.push(reason('BACKUP_NOT_RESTORABLE', 'deploy.finalBackupNotRestorable'));
    const items = Array.isArray(rec.items) ? rec.items : [];
    for (const item of required) if (!items.includes(item)) out.push(reason('BACKUP_INCOMPLETE', 'deploy.finalBackupIncomplete', { item }));
    return [];
  });
  if (bad.length > 0) return [...out.filter((r) => r.startsWith('RUNBOOK_')), reason('BACKUP_MISSING', 'deploy.finalBackupMissing')];
  return out;
}

/** Reasons the deploy approval does not hold for this run, target, package and the delivery on disk now; `expires` is set when it exists. */
function approvalReasons(run: Run, targetId: string, deliveryNow: string, packageNow: string): { reasons: string[]; expires: string } {
  let expires = '';
  const bad = approvalValid(run, `deploy-${targetId}.json`, (rec) => {
    const out: string[] = [];
    if (rec.run_id !== run.task.run_id) out.push('APPROVAL_FOR_OTHER_RUN');
    if (rec.target_id !== targetId) out.push('APPROVAL_FOR_OTHER_TARGET');
    if (rec.package_fingerprint !== packageNow) out.push('APPROVAL_FOR_OTHER_PACKAGE');
    if (deliveryNow === '' || rec.delivery_fingerprint !== deliveryNow) out.push('APPROVAL_FOR_OTHER_DELIVERY');
    const at = typeof rec.expires_at === 'string' ? rec.expires_at : '';
    if (at !== '') expires = at;
    if (!(Date.parse(at) > Date.now())) out.push('APPROVAL_EXPIRED');
    return out;
  });
  const keys: Record<string, MessageKey> = {
    APPROVAL_FOR_OTHER_RUN: 'deploy.finalApprovalOtherRun',
    APPROVAL_FOR_OTHER_TARGET: 'deploy.finalApprovalOtherTarget',
    APPROVAL_FOR_OTHER_PACKAGE: 'deploy.finalApprovalOtherPackage',
    APPROVAL_FOR_OTHER_DELIVERY: 'deploy.finalApprovalOtherDelivery',
    APPROVAL_EXPIRED: 'deploy.finalApprovalExpired',
  };
  const reasons = bad.map((code) => (code in keys ? reason(code, keys[code]!, { at: expires }) : reason('APPROVAL_MISSING', 'deploy.finalApprovalMissing')));
  return { reasons, expires };
}

/**
 * `final-gate`: the last check before a person deploys by hand. Collects every reason (it does not stop at the first).
 * PASS reserves the target for this run and records FINAL; BLOCKED records FINAL as BLOCKED and leaves the run state alone.
 */
export const finalGateCommand: CommandDef = {
  name: 'final-gate',
  tier: 'system',
  options: { 'run-id': { type: 'string' } },
  run: async (a) => {
    const run = loadRun(reqToken(a, 'run-id'));
    assertNotTerminal(run);
    const projectId = run.task.project_id;
    const runId = run.task.run_id;
    const targetId = run.task.deployment_target_id;
    if (!targetId) {
      const none = [reason('NO_TARGET', 'deploy.finalNoTarget')];
      saveGate(run, 'FINAL', 'BLOCKED', none);
      return { command: 'final-gate', status: 'BLOCKED', reasons: none };
    }

    const reasons: string[] = [];
    if (run.state.status !== 'READY_FOR_DEPLOYMENT') reasons.push(reason('STATE', 'deploy.finalState', { status: run.state.status }));
    const g5 = gateValid(run, 'G5');
    if (!g5.valid) reasons.push(reason('G5', 'deploy.finalG5', { why: g5.reason }));

    const stored = readJson<{ detail?: { delivery_fingerprint?: string } }>(path.join(run.dir, 'evidence', 'gates', 'G5.json'))?.detail?.delivery_fingerprint;
    const deliveryNow = deliveryFingerprint(deliveryDir(run))?.fingerprint ?? '';
    if (deliveryNow === '' || deliveryNow !== stored) reasons.push(reason('DELIVERY_CHANGED', 'deploy.finalDeliveryChanged'));
    const packageNow = readJson<{ detail?: { package_fingerprint?: string } }>(path.join(run.dir, 'evidence', 'gates', 'G5.json'))?.detail?.package_fingerprint ?? '';

    const approval = approvalReasons(run, targetId, deliveryNow, packageNow);
    reasons.push(...approval.reasons);
    const review = reviewValid(run, 'release', deliveryNow);
    const reviewKeys: Record<string, MessageKey> = {
      REVIEW_MISSING: 'deploy.finalReviewMissing',
      REVIEW_FAILED: 'deploy.finalReviewFailed',
      REVIEW_STALE: 'deploy.finalReviewStale',
    };
    if (review !== '') reasons.push(reason(review, reviewKeys[review] ?? 'deploy.finalReviewMissing'));
    reasons.push(...backupReasons(run, targetId));
    for (const r of [pendingReason(projectId, targetId), baselineReason(projectId, targetId, run), reservedReason(projectId, targetId, runId)]) {
      if (r !== null) reasons.push(r);
    }

    if (reasons.length > 0) {
      saveGate(run, 'FINAL', 'BLOCKED', reasons);
      return { command: 'final-gate', status: 'BLOCKED', target_id: targetId, reasons, needs: [t('deploy.finalBlockedNote', { runId })] };
    }
    reserveTarget(projectId, targetId, runId, deliveryNow);
    saveGate(run, 'FINAL', 'PASS', [], { target_id: targetId, package_fingerprint: packageNow, delivery_fingerprint: deliveryNow });
    appendEvent(run.dir, 'final-gate', { target: targetId, fingerprint: deliveryNow, expires_at: approval.expires });
    return {
      command: 'final-gate',
      status: 'PASS',
      target_id: targetId,
      delivery_fingerprint: deliveryNow,
      package_fingerprint: packageNow,
      expires_at: approval.expires,
      reservation: path.join(targetDir(projectId, targetId), 'reservation.json'),
      note: t('deploy.finalPass', { expires: approval.expires }),
    };
  },
};

/**
 * `recover-plan`: writes `<run>/recovery/recovery-plan.md` for the on-site engineer and records its hash.
 * Works from RECOVERY_REQUIRED, or RECOVERY_FAILED (which first goes back to RECOVERY_REQUIRED).
 */
export const recoverPlanCommand: CommandDef = {
  name: 'recover-plan',
  tier: 'system',
  options: { 'run-id': { type: 'string' } },
  run: async (a) => {
    const run = loadRun(reqToken(a, 'run-id'));
    const from = run.state.status;
    if (from !== 'RECOVERY_REQUIRED' && from !== 'RECOVERY_FAILED') {
      return { command: 'recover-plan', status: 'BLOCKED', reasons: [reason('STATE_NOT_RECOVERABLE', 'deploy.recoverNotRecoverable', { status: from })] };
    }
    const target = run.task.deployment_target_id;
    if (!target) return { command: 'recover-plan', status: 'BLOCKED', reasons: [reason('NO_TARGET', 'deploy.recoverNoTarget')] };
    const project = run.task.project_id;
    const current = readJson<{ sha?: unknown }>(path.join(deploymentsDir(), project, target, 'current.json'));
    const pending = readPending(project, target);
    const backup = readJson<{ backup_ref?: unknown; restorable?: unknown; items?: unknown }>(path.join(run.dir, 'approvals', `backup-${target}.json`));
    const analysis = readJson<ChangeAnalysis>(path.join(run.dir, 'scope', 'change-analysis.json')) ?? {};
    const order = orderOf(analysis);
    const md = renderRecoveryRunPlan({
      locale: currentLocale(),
      project,
      runId: run.task.run_id,
      targetId: target,
      previousSha: typeof current?.sha === 'string' && current.sha !== '' ? current.sha : null,
      failedSha: run.task.target_sha ?? '',
      deployResult: pending?.run_id === run.task.run_id ? pending.result : 'unknown',
      backup: backup
        ? {
            backup_ref: String(backup.backup_ref ?? ''),
            restorable: String(backup.restorable ?? 'unknown'),
            items: Array.isArray(backup.items) ? backup.items.map(String) : [],
          }
        : null,
      hasDbChange: order.files.length + order.rollback.length > 0,
      rollbackScript: `90_rollback${scriptExt(findTarget(run.project, target)?.os ?? 'windows')}`,
    });
    const dir = path.join(run.dir, 'recovery');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'recovery-plan.md');
    fs.writeFileSync(file, md, 'utf8');
    // The rollback checklist the engineer fills after the rollback (Ruling 11); rewritten with each plan.
    writeJsonAtomic(
      path.join(dir, 'rollback-checklist.template.json'),
      rollbackChecklistTemplate({
        locale: currentLocale(),
        runId: run.task.run_id,
        targetId: target,
        previousSha: typeof current?.sha === 'string' && current.sha !== '' ? current.sha : null,
      }),
    );
    const sha = sha256File(file);
    writeJsonAtomic(path.join(dir, 'plan.json'), { run_id: run.task.run_id, sha256: sha, generated_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z') });
    if (from === 'RECOVERY_FAILED') setRunState(run.dir, 'RECOVERY_REQUIRED', t('deploy.recoverPhaseDetail'), '09_recover');
    setPhaseStatus(run.dir, '09_recover', 'WAITING_USER', t('deploy.recoverPhaseDetail'));
    setRunState(run.dir, 'RECOVERY_PLAN_READY', t('deploy.recoverPhaseDetail'), '09_recover');
    appendEvent(run.dir, 'recover-plan', { target, sha256: sha });
    return { command: 'recover-plan', status: 'DONE', plan: file, sha256: sha, state: 'RECOVERY_PLAN_READY' };
  },
};

export const deployCommands: CommandDef[] = [runbookDraftCommand, deployPrepCommand, recordReviewCommand, finalGateCommand, recoverPlanCommand];
