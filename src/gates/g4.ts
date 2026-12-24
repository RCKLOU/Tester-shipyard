import fs from 'node:fs';
import path from 'node:path';
import { gateValid, type GateRecord } from '../core/gates.js';
import { protectText } from '../core/redact.js';
import { ShipyardError } from '../core/result.js';
import { loadRun, type Run } from '../core/run.js';
import { reason, t } from '../i18n/index.js';
import { readJson } from '../core/store.js';
import { currentFingerprint, readManifest, readVerify } from '../package/verify.js';
import { analysisConfirmed } from '../commands/analyze.js';
import { scopeConfirmed } from '../commands/acquire.js';
import { testPlanConfirmed } from '../commands/smoke-plan.js';
import { evaluateG3, hasSite, MANIFEST_REL, type EvidenceManifest } from './g3.js';

interface PackageSidecar {
  session: string;
  pr: string;
  package_sha256?: string;
  headed?: boolean;
  visible_confirmation?: unknown;
  failed?: number;
}

const HOUR_MS = 3600 * 1000;
const runPath = (run: Run, rel: string): string => path.join(run.dir, ...rel.split('/'));
const sortedPrs = (prs: unknown[] | undefined): string[] => (prs ?? []).map(String).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/** '' when G3 is recorded, fits the run now and still holds against today's evidence; otherwise why not. */
function g3Current(run: Run): string {
  const g = gateValid(run, 'G3');
  if (!g.valid) return g.reason;
  // A record (and its report) from an earlier PASS must not stand in for evidence that has since changed.
  const v = evaluateG3(run);
  return v.reasons.length > 0 ? t('package.g3NowBlocks', { reasons: v.reasons.join('; ') }) : '';
}

/**
 * REF3 4.3: '' when this run may package, otherwise the reason. Without reuse this run's G3 must hold now.
 * With `reuse_test_from_run` the other run's G3 counts if it tested the same content.
 */
export function testEligibility(run: Run): string {
  const task = run.task;
  if (!task.reuse_test_from_run) return g3Current(run);

  let other: Run;
  try {
    other = loadRun(task.reuse_test_from_run);
  } catch (e) {
    return e instanceof ShipyardError ? t('package.reuseUnreadableCode', { id: task.reuse_test_from_run, code: e.code }) : t('package.reuseUnreadable', { id: task.reuse_test_from_run });
  }
  if (other.task.project_id !== task.project_id) return t('package.reuseOtherProject');

  const mine = readJson<{ target_tree?: string }>(runPath(run, 'scope/source.json'));
  const theirs = readJson<{ target_tree?: string; selection?: { kind?: string } | null }>(runPath(other, 'scope/source.json'));
  if (theirs?.selection?.kind === 'pull-request') {
    if (!mine?.target_tree || mine.target_tree !== theirs.target_tree) {
      return t('package.reuseTreeDiffers');
    }
    const tested = sortedPrs(other.task.testing_scope?.prs);
    const delivered = sortedPrs(task.delivery_scope?.prs);
    if (tested.join(',') !== delivered.join(',')) return t('package.reusePrsDiffer', { tested: tested.join(','), delivered: delivered.join(',') });
  } else {
    if (other.task.target_sha !== task.target_sha) return t('package.reuseOtherSha');
    if (other.task.scope_hash !== task.scope_hash) return t('package.reuseOtherScope');
  }

  const why = g3Current(other);
  if (why !== '') return t('package.reuseWrapped', { why });
  const at = Date.parse(readJson<GateRecord>(path.join(other.dir, 'evidence', 'gates', 'G3.json'))?.at ?? '');
  if (Number.isNaN(at) || Date.now() - at > run.project.testing.evidence_max_age_hours * HOUR_MS) return t('package.reuseExpired');
  return '';
}

/**
 * What this run itself must hold before it may package, with or without a reused test (REF3 4.3, 4.7): G1, the confirmed scope,
 * the confirmed analysis and, for a project with a site, the confirmed test plan. Empty when all hold.
 */
export function chainReasons(run: Run): string[] {
  const reasons: string[] = [];
  const g1 = gateValid(run, 'G1');
  if (!g1.valid) reasons.push(reason('G1_NOT_VALID', 'package.g1NotValid', { reason: g1.reason }));
  if (!scopeConfirmed(run)) reasons.push(reason('SCOPE_NOT_CONFIRMED', 'package.scopeNotConfirmed'));
  if (run.state.phases['02_analyze']?.status !== 'PASS') reasons.push(reason('ANALYSIS_MISSING', 'package.analysisMissing'));
  else if (!analysisConfirmed(run)) reasons.push(reason('ANALYSIS_NOT_CONFIRMED', 'package.analysisNotConfirmed'));
  if (hasSite(run, reasons) && !testPlanConfirmed(run)) reasons.push(reason('TEST_PLAN_NOT_CONFIRMED', 'package.testPlanNotConfirmed'));
  return reasons;
}

/** Browser sidecars bound to this package whose packet is still in the evidence manifest (superseded sessions are history). */
function packageSidecars(run: Run, fingerprint: string, manifest: EvidenceManifest | null): PackageSidecar[] {
  const root = runPath(run, 'evidence/browser');
  if (!fs.existsSync(root)) return [];
  const listed = new Set((manifest?.evidence ?? []).map((e) => String(e.id)));
  const out: PackageSidecar[] = [];
  for (const s of fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort()) {
    for (const f of fs.readdirSync(path.join(root, s)).filter((n) => /^smoke-.+\.shipyard\.json$/.test(n)).sort()) {
      const side = readJson<PackageSidecar>(path.join(root, s, f));
      if (side === null || String(side.package_sha256 ?? '').toLowerCase() !== fingerprint.toLowerCase()) continue;
      if (!listed.has(`pw-smoke-${side.pr}-${s}`)) continue;
      out.push({ ...side, session: s });
    }
  }
  return out;
}

/** G4 (REF3 4.7): the verified package is intact, tests hold, and a person watched a smoke on that very package. */
export function evaluateG4(run: Run): { reasons: string[]; notes: string[] } {
  const reasons: string[] = [];
  const notes: string[] = [];
  const out = (): { reasons: string[]; notes: string[] } => ({ reasons: reasons.map(protectText), notes });

  const manifest = readManifest(run);
  const verify = readVerify(run);
  if (manifest === null || verify === null || verify.status !== 'PASS' || verify.fingerprint !== manifest.fingerprint) {
    reasons.push(reason('PACKAGE_NOT_VERIFIED', 'package.notVerifiedRebuild'));
    return out();
  }
  if (manifest.diagnostic === true) reasons.push(reason('PACKAGE_DIAGNOSTIC_ONLY', 'package.diagnosticOnly'));
  if (currentFingerprint(run) !== manifest.fingerprint) reasons.push(reason('PACKAGE_HASH_MISMATCH', 'package.hashMismatch'));
  reasons.push(...chainReasons(run));
  const eligible = testEligibility(run);
  if (eligible !== '') reasons.push(reason('NO_TEST_PASS', 'package.noTestPass', { eligible }));

  if (hasSite(run, reasons)) {
    const sides = packageSidecars(run, manifest.fingerprint, readJson<EvidenceManifest>(runPath(run, MANIFEST_REL)));
    if (sides.length === 0) {
      reasons.push(reason('PACKAGE_SMOKE_MISSING', 'package.smokeMissing'));
    } else if (sides.some((s) => s.headed !== true || s.visible_confirmation == null || (s.failed ?? 1) > 0)) {
      reasons.push(reason('PACKAGE_SMOKE_INVALID', 'package.smokeInvalid'));
    }
  } else {
    notes.push(reason('NO_SITE', 'package.noSite'));
  }
  return out();
}
