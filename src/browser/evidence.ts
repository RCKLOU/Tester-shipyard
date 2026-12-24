import fs from 'node:fs';
import path from 'node:path';
import { sha256File } from '../core/hash.js';
import { protectDeep, protectText } from '../core/redact.js';
import { fail, type Result } from '../core/result.js';
import { reason, t as tr } from '../i18n/index.js';
import type { Run } from '../core/run.js';
import { appendEvent, readJson, writeJsonAtomic } from '../core/store.js';
import { confirmedTestPlan } from '../commands/smoke-plan.js';

const now = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

interface ResultCase {
  case: string;
  pr: string;
  role: string;
  item: string;
  path: string;
  verdict: string;
  observed: string;
}

interface BrowserResults {
  run_id: string;
  session: string;
  headed: boolean;
  playwright_version: string;
  browser: string;
  package_sha256: string;
  started_at: string;
  ended_at: string;
  cases: ResultCase[];
}

interface ManifestEntry {
  id: string;
  [k: string]: unknown;
}

interface Manifest {
  schema_version: string;
  generated_at: string;
  base: string;
  head: string;
  evidence: ManifestEntry[];
}

interface Sidecar {
  package_sha256?: string;
  failed?: number;
}

interface VisibleApproval {
  approved_by: string;
  approved_at: string;
}

const evidenceDir = (run: Run): string => path.join(run.dir, 'evidence');
const visiblePath = (run: Run, session: string): string => path.join(run.dir, 'approvals', `visible-${session}.json`);

/** Records that a person watched the browser session. No terminal-state check and no fingerprint binding (REF3 2.3). */
export function confirmVisible(run: Run, session: string, approvedBy: string): Result {
  writeJsonAtomic(visiblePath(run, session), {
    run_id: run.task.run_id,
    session,
    approved_by: protectText(approvedBy),
    approved_at: now(),
    statement: tr('env.visibleStatement', undefined, run.task.locale ?? 'en'),
  });
  appendEvent(run.dir, 'visible-confirmed', { session, by: approvedBy });
  return { command: 'confirm-visible', status: 'DONE', session };
}

const unique = (xs: string[]): string[] => [...new Set(xs)];

/** Turns `browser/<session>/results.json` into per-PR packets, manifest entries and sidecars (REF3 2.4). */
export function browserEvidence(run: Run, session: string, asPackage: boolean): Result {
  const resultsPath = path.join(run.dir, 'browser', session, 'results.json');
  const res = readJson<BrowserResults>(resultsPath);
  if (res === null) fail('BROWSER_RESULTS_MISSING', tr('env.resultsMissing', { path: `browser/${session}/results.json` }));
  const t = run.task;
  const packageSha = res.package_sha256 ?? '';
  const reasons: string[] = [];
  if (!res.headed) reasons.push(tr('env.notHeaded'));
  if (String(res.run_id) !== t.run_id) reasons.push(tr('env.otherRun'));
  const visible = readJson<VisibleApproval>(visiblePath(run, session));
  if (visible === null) reasons.push(tr('env.noVisibleConfirm', { session }));
  if (asPackage && packageSha === '') reasons.push(reason('PACKAGE_SHA_MISSING', 'env.packageShaMissing'));

  // The cases that ran must be exactly the plan a person confirmed; anything else registers nothing.
  const plan = confirmedTestPlan(run);
  const planIssues: string[] = [];
  const cases = Array.isArray(res.cases) ? res.cases : [];
  if (plan === null) {
    planIssues.push(reason('TEST_PLAN_NOT_CONFIRMED', 'env.evPlanNotConfirmed'));
  } else {
    const planned = (plan.case_ids ?? []).map(String);
    const ran = cases.map((c) => String(c.case));
    const notRun = planned.filter((c) => !ran.includes(c));
    const extra = ran.filter((c) => !planned.includes(c));
    if (notRun.length > 0) planIssues.push(reason('PLAN_CASES_NOT_RUN', 'env.planCasesNotRun', { cases: notRun.join(',') }));
    if (extra.length > 0) planIssues.push(reason('CASES_NOT_IN_PLAN', 'env.casesNotInPlan', { cases: extra.join(',') }));
  }
  if (planIssues.length > 0) {
    return { command: 'browser-evidence', status: 'BLOCKED', reasons: [...reasons, ...planIssues].map(protectText), packets: [] };
  }

  const manifestPath = path.join(evidenceDir(run), 'external-evidence-manifest.json');
  const manifest: Manifest = readJson<Manifest>(manifestPath) ?? {
    schema_version: '1.0',
    generated_at: now(),
    base: t.baseline_sha ?? '',
    head: t.target_sha ?? '',
    evidence: [],
  };
  const packets: { pr: string; status: string; id: string }[] = [];
  const superseded: string[] = [];
  const tool = `Playwright ${res.playwright_version} ${res.headed ? 'headed' : 'headless'} (${res.browser}) via Shipyard`;

  for (const pr of unique(cases.map((c) => String(c.pr)).filter((p) => p !== ''))) {
    const mine = cases.filter((c) => String(c.pr) === pr);
    const items = mine.map((c) => ({ pr, item: c.item, role: c.role, path: c.path, verdict: c.verdict, observed: c.observed }));
    const status = items.some((i) => i.verdict === 'FAIL') ? 'FAIL' : items.some((i) => i.verdict !== 'PASS' && i.verdict !== 'NOT_APPLICABLE') ? 'UNKNOWN' : 'PASS';
    const rel = `browser/${session}/smoke-${pr}.json`;
    const file = path.join(evidenceDir(run), ...rel.split('/'));
    writeJsonAtomic(file, protectDeep({ status, tier: '1-2-browser', environment: t.environment_name, generated_at: now(), items }));
    const hash = sha256File(file).toUpperCase();
    const id = `pw-smoke-${pr}-${session}`;
    const entry: ManifestEntry = {
      id,
      type: 'manual',
      format: 'generic-json',
      path: rel,
      required: true,
      prs: [pr],
      tool: protectText(tool),
      commit: t.target_sha ?? '',
      generated_at: now(),
      maxAgeHours: run.project.testing.evidence_max_age_hours,
      sha256: hash,
    };

    // A newer session for the same PR and the same target (same package) supersedes older ones in the manifest.
    // The older packets and sidecars stay on disk and are listed in superseded.jsonl.
    const prefix = `pw-smoke-${pr}-`;
    for (const old of manifest.evidence.filter((e) => String(e.id).startsWith(prefix) && e.id !== id)) {
      const oldSession = String(old.id).slice(prefix.length);
      const oldSide = readJson<Sidecar>(path.join(evidenceDir(run), 'browser', oldSession, `smoke-${pr}.shipyard.json`));
      if (oldSide !== null && String(oldSide.package_sha256 ?? '') !== packageSha) continue;
      manifest.evidence = manifest.evidence.filter((e) => e.id !== old.id);
      const ledger = { at: now(), pr, superseded: String(old.id), by: id, failed_in_superseded: oldSide === null ? -1 : Number(oldSide.failed ?? -1) };
      fs.mkdirSync(path.join(evidenceDir(run), 'browser'), { recursive: true });
      fs.appendFileSync(path.join(evidenceDir(run), 'browser', 'superseded.jsonl'), `${JSON.stringify(protectDeep(ledger))}\n`, 'utf8');
      superseded.push(String(old.id));
    }
    manifest.evidence = [...manifest.evidence.filter((e) => e.id !== id), entry];

    writeJsonAtomic(
      path.join(evidenceDir(run), 'browser', session, `smoke-${pr}.shipyard.json`),
      protectDeep({
        run_id: t.run_id,
        session,
        pr,
        target: asPackage ? 'package' : 'source',
        target_sha: t.target_sha,
        package_sha256: packageSha,
        environment: t.environment_name,
        tool,
        headed: Boolean(res.headed),
        visible_confirmation: visible === null ? null : { method: 'person-confirmed', by: visible.approved_by, at: visible.approved_at },
        cases: mine.length,
        failed: items.filter((i) => i.verdict === 'FAIL').length,
        evidence_sha256: hash,
        results_sha256: sha256File(resultsPath),
        started_at: res.started_at,
        ended_at: res.ended_at,
      }),
    );
    packets.push({ pr, status, id });
  }

  manifest.generated_at = now();
  writeJsonAtomic(manifestPath, manifest);
  appendEvent(run.dir, 'browser-evidence', { session, packets: packets.length, superseded: superseded.length });
  return {
    command: 'browser-evidence',
    status: reasons.length > 0 ? 'BLOCKED' : 'PASS',
    reasons: reasons.map(protectText),
    packets,
    superseded,
    manifest: 'evidence/external-evidence-manifest.json',
  };
}
