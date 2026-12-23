import fs from 'node:fs';
import path from 'node:path';
import { gateValid } from '../core/gates.js';
import { sha256File } from '../core/hash.js';
import { protectText } from '../core/redact.js';
import { ShipyardError } from '../core/result.js';
import type { Run } from '../core/run.js';
import { readJson } from '../core/store.js';
import { testPlanConfirmed } from '../commands/smoke-plan.js';
import { reason, t, type Locale } from '../i18n/index.js';
import { loadRepoConfig } from '../project/profile.js';

export interface TestRun {
  exit_code: number;
  report_path: string;
  report_sha256: string;
  tests: number;
  failures: number;
  errors: number;
  skipped: number;
  target_sha: string;
  at: string;
}

export interface EvidenceEntry {
  id: string;
  path?: string;
  sha256?: string;
  commit?: string;
  generated_at?: string;
  maxAgeHours?: number;
  required?: boolean;
  tool?: string;
  [k: string]: unknown;
}

export interface EvidenceManifest {
  evidence: EvidenceEntry[];
  [k: string]: unknown;
}

interface Sidecar {
  session?: string;
  package_sha256?: string;
  headed?: boolean;
  visible_confirmation?: unknown;
  target_sha?: string | null;
  failed?: number;
}

export interface G3Verdict {
  reasons: string[];
  notes: string[];
  /** Per delivered PR: how many sidecars were considered. Empty when browser smoke is not required. */
  browser: { pr: string; sessions: string[] }[];
}

export const MANIFEST_REL = 'evidence/external-evidence-manifest.json';
const HOUR_MS = 3600 * 1000;

const runPath = (run: Run, rel: string): string => path.join(run.dir, ...rel.split('/'));
const prName = (p: unknown): string => (/^\d+$/.test(String(p)) ? `PR${String(p)}` : String(p));

/** External evidence checks (REF3 3, steps 15-18) for every manifest entry that is required. */
function evidenceReasons(run: Run, manifest: EvidenceManifest | null): string[] {
  const reasons: string[] = [];
  if (!manifest || !Array.isArray(manifest.evidence)) return reasons;
  const dir = path.dirname(runPath(run, MANIFEST_REL));
  const target = run.task.target_sha ?? '';
  for (const e of manifest.evidence) {
    if (e.required === false) continue;
    const id = String(e.id);
    if (!e.sha256) {
      reasons.push(reason('EVIDENCE_HASH_MISSING', 'test.evidenceHashMissing', { id }));
      continue;
    }
    const file = path.resolve(dir, String(e.path ?? ''));
    const inside = !path.relative(dir, file).startsWith('..') && !path.isAbsolute(path.relative(dir, file));
    if (!inside || sha256File(file) !== String(e.sha256).toLowerCase()) {
      reasons.push(reason('EVIDENCE_TAMPERED', 'test.evidenceTampered', { id }));
    }
    if (e.commit && !target.startsWith(String(e.commit))) {
      reasons.push(reason('EVIDENCE_WRONG_COMMIT', 'test.evidenceWrongCommit', { id, commit: String(e.commit) }));
    }
    const at = e.generated_at ? Date.parse(String(e.generated_at)) : NaN;
    if (Number.isNaN(at)) {
      reasons.push(reason('EVIDENCE_UNDATED', 'test.evidenceUndated', { id }));
      continue;
    }
    const max = typeof e.maxAgeHours === 'number' ? e.maxAgeHours : run.project.testing.evidence_max_age_hours;
    if (Date.now() - at > max * HOUR_MS) reasons.push(reason('EVIDENCE_EXPIRED', 'test.evidenceExpired', { id, max }));
  }
  return reasons;
}

/** Source-site browser sidecars of one PR whose packet is still listed in the manifest (superseded sessions do not count). */
function sidecarsFor(run: Run, pr: string, manifest: EvidenceManifest | null): Sidecar[] {
  const root = runPath(run, 'evidence/browser');
  let sessions: string[] = [];
  try {
    sessions = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  } catch {
    return [];
  }
  const listed = new Set((manifest?.evidence ?? []).map((e) => String(e.id)));
  const out: Sidecar[] = [];
  for (const s of sessions) {
    const side = readJson<Sidecar>(path.join(root, s, `smoke-${pr}.shipyard.json`));
    if (side === null || String(side.package_sha256 ?? '') !== '') continue;
    if (!listed.has(`pw-smoke-${pr}-${s}`)) continue;
    out.push({ ...side, session: s });
  }
  return out;
}

/** Whether this project has a site to browse: `commands.start_site` in the repo config (a library has none). */
export function hasSite(run: Run, reasons: string[]): boolean {
  try {
    return Boolean(loadRepoConfig(path.join(run.dir, 'source'), run.project.preset).config.commands.start_site);
  } catch (e) {
    reasons.push(e instanceof ShipyardError ? `${e.code}: ${e.message}` : 'REPO_CONFIG_UNREADABLE');
    return false;
  }
}

/** G3 (REF3 3): environment, plan and test run, then external evidence, then browser smoke per delivered PR. */
export function evaluateG3(run: Run): G3Verdict {
  const task = run.task;
  const reasons: string[] = [];
  const notes: string[] = [];
  const browser: G3Verdict['browser'] = [];
  const out = (): G3Verdict => ({ reasons: reasons.map(protectText), notes, browser });

  if (!fs.existsSync(runPath(run, 'testing/testing-env.json'))) {
    reasons.push(reason('TESTING_ENV_MISSING', 'test.testingEnvMissing'));
    return out();
  }
  const g2 = gateValid(run, 'G2');
  if (!g2.valid) reasons.push(`G2: ${g2.reason}`);
  if (!testPlanConfirmed(run)) {
    reasons.push(reason('TEST_PLAN_NOT_CONFIRMED', 'test.testPlanNotConfirmed'));
  }
  if (task.risk === 'high' && task.test_depth !== 'full') reasons.push(reason('DEPTH_INSUFFICIENT', 'test.depthInsufficient'));

  const tr = readJson<TestRun>(runPath(run, 'testing/test-run.json'));
  if (tr === null) {
    reasons.push(reason('NO_TEST_RUN', 'test.noTestRun'));
    return out();
  }
  if (tr.target_sha !== task.target_sha) {
    reasons.push(reason('TEST_RUN_WRONG_COMMIT', 'test.testRunWrongCommit', { ran: String(tr.target_sha).slice(0, 12), target: String(task.target_sha).slice(0, 12) }));
  }
  if (tr.exit_code !== 0) reasons.push(reason('TEST_COMMAND_FAILED', 'test.testCommandFailed', { exit: tr.exit_code }));
  const report = tr.report_path ? runPath(run, tr.report_path) : '';
  if (report === '' || !fs.existsSync(report)) {
    reasons.push(reason('TEST_REPORT_MISSING', 'test.testReportMissing'));
  } else {
    if (sha256File(report) !== tr.report_sha256) reasons.push(reason('TEST_REPORT_TAMPERED', 'test.testReportTampered'));
    if (!(tr.tests > 0)) reasons.push(reason('TEST_REPORT_EMPTY', 'test.testReportEmpty'));
    if (tr.failures + tr.errors > 0) reasons.push(reason('TEST_FAILURES', 'test.testFailures', { failures: tr.failures, errors: tr.errors }));
  }

  const manifest = readJson<EvidenceManifest>(runPath(run, MANIFEST_REL));
  reasons.push(...evidenceReasons(run, manifest));

  if (run.project.testing.require_browser_smoke && hasSite(run, reasons)) {
    for (const raw of task.delivery_scope?.prs ?? []) {
      const pr = prName(raw);
      const sides = sidecarsFor(run, pr, manifest);
      browser.push({ pr, sessions: sides.map((s) => String(s.session)) });
      if (sides.length === 0) {
        reasons.push(reason('BROWSER_SMOKE_MISSING', 'test.browserSmokeMissing', { pr }));
      } else if (!sides.some((s) => s.headed === true && s.visible_confirmation != null && s.target_sha === task.target_sha && s.failed === 0)) {
        reasons.push(reason('BROWSER_SMOKE_INVALID', 'test.browserSmokeInvalid', { pr }));
      }
    }
  } else if (!run.project.testing.require_browser_smoke) {
    notes.push(reason('NO_BROWSER_SMOKE_REQUIRED', 'test.noBrowserSmokeRequired'));
  }
  return out();
}

/** The text of `delivery/03_test-report.md`; counts and ids only, never test output. */
export function renderTestReport(run: Run, v: G3Verdict): string {
  const task = run.task;
  const loc: Locale = task.locale ?? 'en';
  const tr = readJson<TestRun>(runPath(run, 'testing/test-run.json'));
  const manifest = readJson<EvidenceManifest>(runPath(run, MANIFEST_REL));
  const ids = (manifest?.evidence ?? []).map((e) => `- \`${String(e.id)}\``);
  const smoke = v.browser.map(
    (b) => `- ${b.pr}: ${b.sessions.length > 0 ? t('test.docSession', { sessions: b.sessions.join(', ') }, loc) : t('test.docSessionNone', undefined, loc)}`,
  );
  const none = t('test.docNone', undefined, loc);
  return protectText(
    [
      `# ${t('test.docTitle', { project: task.project_id }, loc)}`,
      '',
      `- ${t('test.docRun', { runId: task.run_id }, loc)}`,
      `- ${t('test.docTarget', { sha: task.target_sha ?? '' }, loc)}`,
      `- ${t('test.docEnvironment', { environment: task.environment_name, depth: task.test_depth }, loc)}`,
      '',
      `## ${t('test.docSecTestRun', undefined, loc)}`,
      '',
      `- ${t('test.docExitCode', { code: tr?.exit_code ?? '' }, loc)}`,
      `- ${t('test.docCounts', { tests: tr?.tests ?? 0, failures: tr?.failures ?? 0, errors: tr?.errors ?? 0, skipped: tr?.skipped ?? 0 }, loc)}`,
      `- ${t('test.docReport', { path: tr?.report_path ?? '', sha: tr?.report_sha256 ?? '' }, loc)}`,
      '',
      `## ${t('test.docSecEvidence', undefined, loc)}`,
      '',
      ids.length > 0 ? ids.join('\n') : none,
      '',
      `## ${t('test.docSecBrowser', undefined, loc)}`,
      '',
      smoke.length > 0 ? smoke.join('\n') : t('test.docNotRequired', undefined, loc),
      '',
      `## ${t('test.docSecNotes', undefined, loc)}`,
      '',
      v.notes.length > 0 ? v.notes.map((n) => `- ${n}`).join('\n') : none,
      '',
    ].join('\n'),
  );
}
