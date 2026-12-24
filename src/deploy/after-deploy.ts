import fs from 'node:fs';
import path from 'node:path';
import { gateValid } from '../core/gates.js';
import { registerExecutor } from '../core/human.js';
import { protectText } from '../core/redact.js';
import { loadRun } from '../core/run.js';
import { setPhaseStatus, setRunState, type PhaseStatus, type State } from '../core/state.js';
import { appendEvent, deploymentsDir, readJson as readJ, writeJsonAtomic } from '../core/store.js';
import { reason, t, type MessageKey } from '../i18n/index.js';
import { checkProdApproval, PROD_VERIFIABLE, type ProdApproval } from '../prodverify/approval.js';
import type { ProdEvidence } from '../prodverify/evidence.js';
import { prodDir, readPlan } from '../prodverify/plan.js';
import { sha256File } from '../core/hash.js';
import { deployValidHours, prodEvidencePath, prodVerifyBinding } from './approval-binding.js';
import { checkChecklist } from './checklist.js';
import { deliveryDir, deliveryFingerprint } from './delivery.js';
import { releaseRunLocks, releaseRunResources } from '../run/resources.js';
import { readPending, writePending, appendHistoryOnce, writeCurrent, removePending, type EvidenceSource, type PendingRecord } from './records.js';
import { readReservation, releaseTarget } from './reservation.js';
import { reviewValid } from './review.js';

const now = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

const OUTCOME: Record<string, { state: State; phase: PhaseStatus }> = {
  success: { state: 'DEPLOYED_PENDING_VERIFY', phase: 'PASS' },
  failed: { state: 'RECOVERY_REQUIRED', phase: 'FAIL' },
  unknown: { state: 'UNKNOWN', phase: 'BLOCKED' },
};

// Runs only after approve has checked the TTY, the typed fingerprint and the binding.
registerExecutor('report-deploy', async (_decision, args, approvedBy) => {
  const run = loadRun(String(args['run-id'] ?? ''));
  const result = String(args.result ?? '');
  const outcome = OUTCOME[result];
  const target = run.task.deployment_target_id;
  if (!outcome || !target) return { blocked: 'STATE_NOT_REPORTABLE' };
  const from = run.state.status;
  if (from === 'UNKNOWN') {
    if (result === 'unknown') return { blocked: 'STILL_UNKNOWN' };
  } else if (from === 'READY_FOR_DEPLOYMENT') {
    const held = readReservation(run.task.project_id, target);
    const heldByRun = held !== null && held.run_id === run.task.run_id;
    if (result === 'success') {
      const fp = deliveryFingerprint(deliveryDir(run));
      const approval = readJ<{ delivery_fingerprint?: unknown }>(path.join(run.dir, 'approvals', `deploy-${target}.json`));
      const ok =
        fp !== null && gateValid(run, 'FINAL').valid && heldByRun &&
        held.delivery_fingerprint === fp.fingerprint && approval?.delivery_fingerprint === fp.fingerprint;
      if (!ok) return { blocked: 'FINAL_GATE_STALE' };
    } else if (!heldByRun) {
      // A deploy that did happen must always be reportable toward recovery: failed and unknown skip the staleness checks.
      return { blocked: 'FINAL_GATE_STALE' };
    }
  } else {
    return { blocked: 'STATE_NOT_REPORTABLE' };
  }

  const manifest = readJ<{ zip?: { sha256?: string } }>(path.join(run.dir, 'artifacts', 'package-manifest.json'));
  const previous = readPending(run.task.project_id, target);
  const rec: PendingRecord = {
    ...(previous?.run_id === run.task.run_id ? previous : {}),
    run_id: run.task.run_id,
    target_id: target,
    sha: run.task.target_sha ?? '',
    package_sha256: manifest?.zip?.sha256 ?? '',
    result: result as PendingRecord['result'],
    reported_by: approvedBy,
    reported_at: now(),
    note: String(args.note ?? ''),
  };
  writePending(run.task.project_id, target, rec);
  appendHistoryOnce(run.task.project_id, target, from === 'UNKNOWN' ? 'deploy-resolved' : 'deploy-reported', { ...rec });
  setPhaseStatus(run.dir, '07_human_deploy', outcome.phase, protectText(t('deploy.reportPhaseDetail', { result })));
  setRunState(run.dir, outcome.state, t('deploy.reportPhaseDetail', { result }), '07_human_deploy');
  appendEvent(run.dir, 'deploy-reported', { target, result, by: approvedBy });
  return { run_id: run.task.run_id, target_id: target, state: outcome.state, result };
});

const PROBLEM: Record<string, MessageKey> = {
  CHECKLIST_INVALID: 'deploy.problemInvalid',
  CHECKLIST_SECRET_FOUND: 'deploy.problemSecret',
  CHECKLIST_INCOMPLETE: 'deploy.problemIncomplete',
  EVIDENCE_MISSING: 'deploy.problemEvidence',
  NOT_APPLICABLE_REFUSED: 'deploy.problemNotApplicable',
  IMMEDIATE_CHECKS_OPEN: 'deploy.problemOpen',
  CHECKLIST_NOT_ALL_PASS: 'deploy.problemNotAllPass',
};

/** A refusal that carries every reason and the item ids behind it, in words the person can act on. */
function refusal(check: ReturnType<typeof checkChecklist>): Record<string, unknown> {
  const problems = check.reasons.map((code) => {
    const key = PROBLEM[code] ?? 'deploy.problemInvalid';
    return t(key, { ids: (check.details[code] ?? []).join(', ') });
  });
  return { blocked: check.reasons[0] ?? 'CHECKLIST_INVALID', reasons: check.reasons, details: check.details, problems };
}

// Runs only after approve has checked the TTY, the typed fingerprint and the binding (which covers the file bytes).
registerExecutor('report-verify', async (_decision, args, approvedBy) => {
  const run = loadRun(String(args['run-id'] ?? ''));
  const target = run.task.deployment_target_id;
  const from = run.state.status;
  const result = String(args.result ?? '');
  const file = typeof args.path === 'string' && args.path !== '' ? args.path : undefined;
  const note = protectText(String(args.note ?? ''));
  if (!target) return { blocked: 'STATE_NOT_REPORTABLE' };
  // From VERIFIED only `fail` is accepted: the final review failed or production is broken (Ruling 12).
  const reportable = from === 'DEPLOYED_PENDING_VERIFY' || from === 'WAITING_FOLLOW_UP' || (from === 'VERIFIED' && result === 'fail');
  if (!reportable) return { blocked: 'STATE_NOT_REPORTABLE' };
  const project = run.task.project_id;
  const pending = readPending(project, target);
  if (!pending || pending.run_id !== run.task.run_id) return { blocked: 'STATE_NOT_REPORTABLE' };

  // Optional machine evidence: only cited in history. It never changes the result or the checklist.
  const cited: { evidence_source: EvidenceSource; prod_evidence_sha256?: string } = { evidence_source: 'manual' };
  const session = typeof args['prod-evidence'] === 'string' && args['prod-evidence'] !== '' ? args['prod-evidence'] : undefined;
  if (session !== undefined) {
    const evFile = prodEvidencePath(run, session);
    const ev = readJ<Partial<ProdEvidence>>(evFile);
    const ok = checkProdApproval(run, { requireUnexpired: false });
    // A wrong state or a missing confirmation is reported as itself, not as a mismatch.
    if (!ok.ok) return { blocked: ok.reason.split(':')[0]!, reasons: [ok.reason] };
    if (ev === null || ev.run_id !== run.task.run_id || ev.approval_binding !== ok.approval.binding || ev.cases_sha256 !== ok.plan.cases_sha256) {
      return { blocked: 'PROD_EVIDENCE_MISMATCH', reasons: [reason('PROD_EVIDENCE_MISMATCH', 'deploy.pvEvidenceMismatch')] };
    }
    cited.evidence_source = 'manual+machine';
    cited.prod_evidence_sha256 = sha256File(evFile);
  }

  const check = file ? checkChecklist(run, file, { allPass: false }) : null;
  if (check && (check.reasons.includes('CHECKLIST_SECRET_FOUND') || check.reasons.includes('CHECKLIST_INVALID'))) {
    return refusal(check);
  }
  const failed = check?.failed ?? [];
  const reportedFail = result === 'fail' || failed.length > 0;

  if (!reportedFail) {
    if (!check || !check.ok) return check ? refusal(check) : { blocked: 'CHECKLIST_INVALID' };
    if (check.pendingLater.length > 0) {
      const detail = t('deploy.verifyFollowUpOpen', { ids: check.pendingLater.join(', ') });
      const evidenceDir = path.join(run.dir, 'evidence', 'verify');
      fs.mkdirSync(evidenceDir, { recursive: true });
      const n = fs.readdirSync(evidenceDir).filter((f) => /^checklist-waiting-\d+\.json$/.test(f)).length + 1;
      fs.writeFileSync(path.join(evidenceDir, `checklist-waiting-${n}.json`), check.bytes!);
      setPhaseStatus(run.dir, '08_verify', 'WAITING_USER', protectText(detail));
      if (from !== 'WAITING_FOLLOW_UP') setRunState(run.dir, 'WAITING_FOLLOW_UP', detail, '08_verify');
      appendEvent(run.dir, 'verify-waiting', { target, open: check.pendingLater.join(','), checklist_sha256: check.sha256, by: approvedBy, note });
      return {
        run_id: run.task.run_id, target_id: target, state: 'WAITING_FOLLOW_UP', open_items: check.pendingLater,
        need_user: true, needs: [t('deploy.needReportVerify', { runId: run.task.run_id })],
      };
    }
    const evidenceDir = path.join(run.dir, 'evidence', 'verify');
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(evidenceDir, 'checklist.json'), check.bytes!);
    writePending(project, target, { ...pending, checklist_sha256: check.sha256 });
    appendHistoryOnce(project, target, 'verified-checks', {
      run_id: run.task.run_id, ...cited, checklist_sha256: check.sha256, verified_by: approvedBy, note,
    });
    setPhaseStatus(run.dir, '08_verify', 'PASS', t('deploy.verifyPhaseDetail', { result: 'pass' }));
    setRunState(run.dir, 'VERIFIED', t('deploy.verifyPhaseDetail', { result: 'pass' }), '08_verify');
    appendEvent(run.dir, 'verify-reported', { target, result: 'pass', by: approvedBy });
    return { run_id: run.task.run_id, target_id: target, state: 'VERIFIED', result: 'pass' };
  }

  const detail = failed.length > 0 ? t('deploy.verifyPhaseDetail', { result: `fail (${failed.join(', ')})` }) : t('deploy.verifyReportedFail');
  if (check?.bytes) {
    const evidenceDir = path.join(run.dir, 'evidence', 'verify');
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(evidenceDir, 'checklist-fail.json'), check.bytes);
  }
  writePending(project, target, { ...pending, verify_failed_at: now() });
  appendHistoryOnce(project, target, 'verify-failed', {
    run_id: run.task.run_id, ...cited, failed, checklist_sha256: check?.sha256 ?? '', verified_by: approvedBy, note,
  });
  setPhaseStatus(run.dir, '08_verify', 'FAIL', protectText(detail));
  setRunState(run.dir, 'RECOVERY_REQUIRED', detail, '08_verify');
  appendEvent(run.dir, 'verify-reported', { target, result: 'fail', by: approvedBy });
  return { run_id: run.task.run_id, target_id: target, state: 'RECOVERY_REQUIRED', result: 'fail', failed };
});

/** True when history.jsonl already holds a 'verified' line for this run. */
function verifiedLogged(project: string, target: string, runId: string): boolean {
  const file = path.join(deploymentsDir(), project, target, 'history.jsonl');
  if (!fs.existsSync(file)) return false;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    try {
      const o = JSON.parse(line) as { event?: unknown; run_id?: unknown };
      if (o.event === 'verified' && o.run_id === runId) return true;
    } catch {
      // a damaged line never matches
    }
  }
  return false;
}

// Runs only after approve has checked the TTY, the typed fingerprint and the binding (run, state, checklist hash).
registerExecutor('finalize', async (_decision, args, approvedBy) => {
  const run = loadRun(String(args['run-id'] ?? ''));
  const target = run.task.deployment_target_id;
  if (!target) return { blocked: 'STATE_NOT_REPORTABLE' };
  if (run.state.status !== 'VERIFIED') return { blocked: 'STATE_NOT_REPORTABLE' };
  const project = run.task.project_id;
  const runId = run.task.run_id;
  const sha = run.task.target_sha ?? '';
  const pending = readPending(project, target);

  // Resume after a crash: the record was written and pending.json is gone; only the release steps remain.
  const current = readJ<{ sha?: unknown }>(path.join(deploymentsDir(), project, target, 'current.json'));
  const resume = pending === null && verifiedLogged(project, target, runId) && current?.sha === sha && sha !== '';
  if (!resume) {
    if (!pending || pending.run_id !== runId || !pending.checklist_sha256) return { blocked: 'STATE_NOT_REPORTABLE' };
    const bad = reviewValid(run, 'final', pending.checklist_sha256);
    if (bad !== '') return { blocked: bad };
    appendHistoryOnce(project, target, 'verified', {
      run_id: runId, sha, package_sha256: pending.package_sha256, evidence_source: 'manual' as EvidenceSource,
      checklist_sha256: pending.checklist_sha256, recorded_by: approvedBy, note: protectText(String(args.note ?? '')),
    });
    writeCurrent(project, target, {
      project_id: project, target_id: target, sha, package_sha256: pending.package_sha256,
      source: 'finalize', recorded_by: approvedBy, verified_at: now(),
    });
    removePending(project, target, runId);
  }
  releaseTarget(project, target, runId, 'verified');
  const detail = t('deploy.finalizePhaseDetail');
  setPhaseStatus(run.dir, '09_finalize', 'PASS', detail);
  setRunState(run.dir, 'DEPLOYMENT_VERIFIED', detail, '09_finalize');
  appendEvent(run.dir, 'finalized', { target, by: approvedBy, resumed: resume });
  const res = await releaseRunResources(loadRun(runId));
  releaseRunLocks(runId, false, res.site === 'changed');
  return { run_id: runId, target_id: target, state: 'DEPLOYMENT_VERIFIED', sha, resumed: resume, ...res };
});

// Runs only after approve has checked the TTY, the typed fingerprint and the binding (run, state, result, file bytes, plan hash).
registerExecutor('report-recovery', async (_decision, args, approvedBy) => {
  const run = loadRun(String(args['run-id'] ?? ''));
  const target = run.task.deployment_target_id;
  const result = String(args.result ?? '');
  const file = typeof args.path === 'string' && args.path !== '' ? args.path : undefined;
  if (!target || !['rolled-back', 'failed', 'unknown', 'superseded'].includes(result)) return { blocked: 'STATE_NOT_REPORTABLE' };
  if (run.state.status !== 'RECOVERY_PLAN_READY') return { blocked: 'STATE_NOT_REPORTABLE' };
  const project = run.task.project_id;
  const runId = run.task.run_id;
  const sha = run.task.target_sha ?? '';
  const note = protectText(String(args.note ?? ''));
  const evidenceDir = path.join(run.dir, 'evidence', 'recovery');

  if (result === 'superseded') {
    appendHistoryOnce(project, target, 'superseded', { run_id: runId, failed_sha: sha, by: approvedBy, note });
    removePending(project, target, runId);
    releaseTarget(project, target, runId, 'superseded');
    const detail = t('deploy.recoverDoneDetail', { result });
    setPhaseStatus(run.dir, '09_recover', 'PASS', detail);
    setRunState(run.dir, 'SUPERSEDED', detail, '09_recover');
    appendEvent(run.dir, 'recovery-reported', { target, result, by: approvedBy });
    const res = await releaseRunResources(loadRun(runId));
    releaseRunLocks(runId, false, res.site === 'changed');
    return { run_id: runId, target_id: target, state: 'SUPERSEDED', result, ...res };
  }

  // rolled-back is checked against the rollback checklist template recover-plan wrote (Ruling 11), not the delivery's.
  const template = path.join(run.dir, 'recovery', 'rollback-checklist.template.json');
  if (!file && result === 'rolled-back') return { blocked: 'CHECKLIST_INVALID' };
  const check = file ? checkChecklist(run, file, { allPass: result === 'rolled-back', template }) : null;
  if (check && (result === 'rolled-back' ? !check.ok : check.reasons.includes('CHECKLIST_SECRET_FOUND') || check.reasons.includes('CHECKLIST_INVALID'))) {
    return refusal(check);
  }
  fs.mkdirSync(evidenceDir, { recursive: true });

  if (result === 'rolled-back') {
    appendHistoryOnce(project, target, 'rolled-back-verified', {
      run_id: runId, sha, evidence_source: 'manual' as EvidenceSource, checklist_sha256: check!.sha256, recorded_by: approvedBy, note,
    });
    fs.writeFileSync(path.join(evidenceDir, 'rollback-checklist.json'), check!.bytes!);
    removePending(project, target, runId);
    releaseTarget(project, target, runId, 'rolled-back');
    const detail = t('deploy.recoverDoneDetail', { result });
    setPhaseStatus(run.dir, '09_recover', 'PASS', detail);
    setRunState(run.dir, 'ROLLED_BACK_VERIFIED', detail, '09_recover');
    appendEvent(run.dir, 'recovery-reported', { target, result, by: approvedBy });
    const res = await releaseRunResources(loadRun(runId));
    releaseRunLocks(runId, false, res.site === 'changed');
    return { run_id: runId, target_id: target, state: 'ROLLED_BACK_VERIFIED', result, ...res };
  }

  // failed | unknown: the reservation and pending.json stay. history.jsonl keeps one line per attempt
  // ('recovery-failed', then 'recovery-failed-2', ...), so a second failure after a re-plan is not lost.
  const attempt = fs.readdirSync(evidenceDir).filter((n) => /^attempt-\d+\.json$/.test(n)).length + 1;
  appendHistoryOnce(project, target, attempt === 1 ? 'recovery-failed' : `recovery-failed-${attempt}`, {
    run_id: runId, attempt, result, evidence_source: 'manual' as EvidenceSource, checklist_sha256: check?.sha256 ?? '', recorded_by: approvedBy, note,
  });
  // No checklist file is allowed here; the small record keeps the attempt count right.
  fs.writeFileSync(path.join(evidenceDir, `attempt-${attempt}.json`), check?.bytes ?? JSON.stringify({ run_id: runId, attempt, result, note }));
  const detail = t('deploy.recoverDoneDetail', { result });
  setPhaseStatus(run.dir, '09_recover', result === 'failed' ? 'FAIL' : 'BLOCKED', protectText(detail));
  setRunState(run.dir, 'RECOVERY_FAILED', detail, '09_recover');
  appendEvent(run.dir, 'recovery-reported', { target, result, attempt, by: approvedBy });
  return { run_id: runId, target_id: target, state: 'RECOVERY_FAILED', result, attempt };
});

// Runs only after approve has checked the TTY, the typed fingerprint and the binding (run, URLs, cases and steps file bytes).
registerExecutor('confirm-prod-verify', async (_decision, args, approvedBy) => {
  const run = loadRun(String(args['run-id'] ?? ''));
  if (!PROD_VERIFIABLE.includes(run.state.status)) return { blocked: 'STATE_NOT_PROD_VERIFIABLE' };
  const plan = readPlan(run);
  if (!plan) return { blocked: 'PROD_PLAN_MISSING' };
  const hours = deployValidHours(typeof args['valid-hours'] === 'string' ? args['valid-hours'] : undefined);
  const at = Date.now();
  const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const record: ProdApproval = {
    run_id: run.task.run_id,
    binding: prodVerifyBinding(run, String(hours)),
    valid_hours: hours,
    approved_by: approvedBy,
    approved_at: iso(at),
    expires_at: iso(at + hours * 3600 * 1000),
  };
  writeJsonAtomic(path.join(prodDir(run), 'approval.json'), record);
  appendEvent(run.dir, 'prod-verify-confirmed', { by: approvedBy, valid_hours: hours });
  const runId = run.task.run_id;
  return {
    run_id: runId,
    expires_at: record.expires_at,
    next: [
      t('deploy.pvNextOpen', { runId, url: plan.url }),
      t('deploy.pvNextRun', { runId, cases: path.join(prodDir(run), 'cases.json') }),
      t('deploy.pvNextFinish', { runId }),
      t('deploy.pvNextClose', { runId }),
      t('deploy.pvNextEvidence', { runId }),
    ],
  };
});
