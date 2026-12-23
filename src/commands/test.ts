import fs from 'node:fs';
import path from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import { runShell } from '../core/exec.js';
import { saveGate } from '../core/gates.js';
import { git } from '../core/git.js';
import { sha256File } from '../core/hash.js';
import { assertSafeToken, protectDeep, protectText } from '../core/redact.js';
import { fail, type CommandDef, type Result } from '../core/result.js';
import { assertNotTerminal, loadRun, type Run } from '../core/run.js';
import { setPhaseStatus, setRunState, stopPhase } from '../core/state.js';
import { appendEvent, readJson, writeJsonAtomic } from '../core/store.js';
import { evaluateG3, MANIFEST_REL, renderTestReport, type EvidenceEntry, type EvidenceManifest, type TestRun } from '../gates/g3.js';
import { reason, t } from '../i18n/index.js';
import { loadRepoConfig } from '../project/profile.js';
import { publishProjectDoc, withdrawProjectDoc } from '../run/render.js';
import { optStr, reqToken } from './acquire.js';
import { judgePackage } from './package.js';

const PHASE = '04_test';
const TEST_TIMEOUT_MS = 30 * 60 * 1000;
const REPORT_DOC = 'delivery/03_test-report.md';

const now = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const runPath = (run: Run, rel: string): string => path.join(run.dir, ...rel.split('/'));
const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

interface Counts {
  tests: number;
  failures: number;
  errors: number;
  skipped: number;
}

/** Sums every `testsuite` element; a suite without a `tests` attribute counts its own `testcase` children. */
export function parseJUnit(xml: string): Counts {
  const sum: Counts = { tests: 0, failures: 0, errors: 0, skipped: 0 };
  const doc: unknown = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    isArray: (name) => name === 'testsuite' || name === 'testcase',
  }).parse(xml);
  const walk = (node: unknown): void => {
    if (!isObj(node)) return;
    for (const [k, v] of Object.entries(node)) {
      if (k === 'testsuite') {
        for (const s of Array.isArray(v) ? v : [v]) {
          if (!isObj(s)) continue;
          sum.tests += s['@_tests'] !== undefined ? num(s['@_tests']) : Array.isArray(s.testcase) ? s.testcase.length : 0;
          sum.failures += num(s['@_failures']);
          sum.errors += num(s['@_errors']);
          sum.skipped += num(s['@_skipped'] ?? s['@_disabled']);
          walk(s);
        }
      } else if (!k.startsWith('@_')) walk(v);
    }
  };
  walk(doc);
  return sum;
}

export const runTestsCommand: CommandDef = {
  name: 'run-tests',
  tier: 'system',
  options: { 'run-id': { type: 'string' } },
  run: async (a) => {
    const run = loadRun(reqToken(a, 'run-id'));
    assertNotTerminal(run);
    const source = path.join(run.dir, 'source');
    if (!fs.existsSync(source)) fail('SOURCE_MISSING', t('test.sourceMissing'));
    const target = run.task.target_sha;
    if (!target) fail('TARGET_NOT_LOCKED', t('test.targetNotLocked'));
    if (git(['rev-parse', 'HEAD'], source).out[0] !== target) fail('SOURCE_MOVED', t('test.sourceMoved'));

    const { config } = loadRepoConfig(source, run.project.preset);
    const command = config.commands.test as string;
    const reportRel = config.commands.test_report ?? '';
    let reportAbs = '';
    if (reportRel !== '') {
      reportAbs = path.resolve(source, reportRel);
      const rel = path.relative(source, reportAbs);
      if (rel.startsWith('..') || path.isAbsolute(rel)) fail('REPO_CONFIG_INVALID', t('test.reportOutsideRepo'));
      fs.rmSync(reportAbs, { force: true }); // an old report must never stand in for this run
    }

    const log = path.join(run.dir, 'artifacts', 'test.log');
    fs.rmSync(log, { force: true });
    const r = await runShell(command, { cwd: source, env: { SHIPYARD_RUN_ID: run.task.run_id }, logFile: log, timeoutMs: TEST_TIMEOUT_MS });

    let counts: Counts = { tests: 0, failures: 0, errors: 0, skipped: 0 };
    let reportPath = '';
    let reportSha = '';
    if (reportAbs !== '' && fs.existsSync(reportAbs)) {
      reportPath = `source/${path.relative(source, reportAbs).split(path.sep).join('/')}`;
      reportSha = sha256File(reportAbs);
      counts = parseJUnit(fs.readFileSync(reportAbs, 'utf8'));
    }
    const rec: TestRun = {
      exit_code: r.timedOut ? 124 : r.code,
      report_path: reportPath,
      report_sha256: reportSha,
      ...counts,
      target_sha: target,
      at: now(),
    };
    writeJsonAtomic(runPath(run, 'testing/test-run.json'), rec);
    appendEvent(run.dir, 'tests-run', { exit_code: rec.exit_code, tests: counts.tests, failures: counts.failures, errors: counts.errors });
    const ok = rec.exit_code === 0 && counts.tests > 0 && counts.failures + counts.errors === 0;
    const out: Result = { command: 'run-tests', status: ok ? 'PASS' : 'BLOCKED', ...rec, log: 'artifacts/test.log' };
    if (!ok) out.reasons = [t('test.testsDidNotPass', { exit: rec.exit_code, tail: r.tail.join(' | ') })].map(protectText);
    return out;
  },
};

export const importEvidenceCommand: CommandDef = {
  name: 'import-evidence',
  tier: 'system',
  options: { 'run-id': { type: 'string' }, path: { type: 'string' } },
  run: async (a) => {
    const run = loadRun(reqToken(a, 'run-id'));
    assertNotTerminal(run);
    const file = optStr(a, 'path');
    if (!file) fail('INVALID_ARGUMENT', t('test.pathRequired'));
    let given: unknown = null;
    try {
      given = readJson<unknown>(file);
    } catch {
      /* reported below */
    }
    const list = isObj(given) && Array.isArray(given.evidence) ? given.evidence.filter(isObj) : null;
    if (list === null) {
      return {
        command: 'import-evidence',
        status: 'BLOCKED',
        reasons: [reason('MANIFEST_UNREADABLE', 'test.manifestUnreadable', { file: path.basename(file) })],
      };
    }
    const srcDir = path.dirname(path.resolve(file));
    const reasons: string[] = [];
    const entries: EvidenceEntry[] = [];
    for (const e of list) {
      const id = String(e.id ?? '');
      try {
        assertSafeToken(id, 'evidence id');
      } catch {
        reasons.push(reason('EVIDENCE_ID_INVALID', 'test.evidenceIdInvalid', { id: protectText(id) }));
        continue;
      }
      const from = path.resolve(srcDir, String(e.path ?? ''));
      const rel = path.relative(srcDir, from);
      if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(from) || !fs.statSync(from).isFile()) {
        reasons.push(reason('EVIDENCE_FILE_MISSING', 'test.evidenceFileMissing', { id }));
        continue;
      }
      // Entry paths are relative to the manifest folder (evidence/).
      const keep = `external/${id}/${path.basename(from)}`;
      fs.mkdirSync(path.dirname(runPath(run, `evidence/${keep}`)), { recursive: true });
      fs.copyFileSync(from, runPath(run, `evidence/${keep}`));
      const entry: EvidenceEntry = { ...e, id, path: keep, required: e.required !== false };
      entries.push(protectDeep(entry));
    }
    if (reasons.length > 0) return { command: 'import-evidence', status: 'BLOCKED', reasons };

    const manifestPath = runPath(run, MANIFEST_REL);
    const manifest: EvidenceManifest = readJson<EvidenceManifest>(manifestPath) ?? {
      schema_version: '1.0',
      generated_at: now(),
      base: run.task.baseline_sha ?? '',
      head: run.task.target_sha ?? '',
      evidence: [],
    };
    const ids = new Set(entries.map((e) => e.id));
    manifest.evidence = [...manifest.evidence.filter((e) => !ids.has(String(e.id))), ...entries];
    manifest.generated_at = now();
    writeJsonAtomic(manifestPath, manifest);
    appendEvent(run.dir, 'evidence-imported', { entries: entries.length });
    return { command: 'import-evidence', status: 'DONE', imported: entries.map((e) => e.id), manifest: MANIFEST_REL };
  },
};

export const gateCommand: CommandDef = {
  name: 'gate',
  tier: 'system',
  options: { 'run-id': { type: 'string' }, gate: { type: 'string' } },
  run: async (a) => {
    const run = loadRun(reqToken(a, 'run-id'));
    assertNotTerminal(run);
    const gate = optStr(a, 'gate');
    if (gate === 'G4') return judgePackage(run);
    if (gate !== 'G3') fail('INVALID_ARGUMENT', t('test.gateNotJudged'));
    setRunState(run.dir, 'RUNNING', t('state.gateG3'), PHASE);

    const v = evaluateG3(run);
    if (v.reasons.length > 0) {
      withdrawProjectDoc(run, REPORT_DOC); // a report from an earlier PASS must not outlive it
      saveGate(run, 'G3', 'BLOCKED', v.reasons, { notes: v.notes });
      const stopped = stopPhase(run, PHASE, 'BLOCKED', v.reasons, 'gate');
      return { ...stopped, gate: 'G3', notes: v.notes, project_doc: false };
    }
    const doc = runPath(run, REPORT_DOC);
    fs.mkdirSync(path.dirname(doc), { recursive: true });
    fs.writeFileSync(doc, renderTestReport(run, v), 'utf8');
    const published = publishProjectDoc(run, REPORT_DOC);
    saveGate(run, 'G3', 'PASS', [], { notes: v.notes, report: REPORT_DOC });
    setPhaseStatus(run.dir, PHASE, 'PASS', t('state.g3Passed'));
    if (run.task.mode === 'test') setRunState(run.dir, 'TEST_PASSED', t('state.g3Passed'), PHASE);
    return { command: 'gate', gate: 'G3', status: 'PASS', reasons: [], notes: v.notes, report: REPORT_DOC, project_doc: published !== '' };
  },
};

export const testCommands: CommandDef[] = [runTestsCommand, importEvidenceCommand, gateCommand];
