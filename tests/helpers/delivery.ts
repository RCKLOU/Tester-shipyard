import fs from 'node:fs';
import path from 'node:path';
import { expect } from 'vitest';
import { runMain } from '../../src/cli.js';
import { recordConfirmation, saveGate } from '../../src/core/gates.js';
import { sha256File } from '../../src/core/hash.js';
import { loadRun, saveTask } from '../../src/core/run.js';
import { MODE_PLANS, setPhaseStatus, type Mode } from '../../src/core/state.js';
import { deploymentsDir, writeJsonAtomic } from '../../src/core/store.js';
import { runbookDir } from '../../src/deploy/runbook.js';
import { browserRun } from './browser.js';
import { json } from './project.js';
import { makeRepo } from './repo.js';
import { writeTgz } from './tgz.js';

const sy = async (...args: string[]) => json((await runMain(args)).stdout);

const suite = `<testsuites><testsuite name="a" tests="1" failures="0" errors="0" skipped="0"><testcase name="t0"/></testsuite></testsuites>`;
const GEN = ["const fs = require('fs');", "fs.mkdirSync('reports', { recursive: true });", `fs.writeFileSync('reports/junit.xml', ${JSON.stringify(suite)});`].join('\n');
const PACK = "const fs = require('fs'), path = require('path');\nfs.copyFileSync(process.env.TEST_TGZ, path.join(process.argv[2], 'pkg.tgz'));\n";
export const SERVER = [
  "const http = require('http');",
  "http.createServer((q, s) => s.end('staged')).listen(Number(process.env.PORT), '127.0.0.1');",
].join('\n');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);

export interface VerifiedOptions {
  home: string;
  work: string;
  /** The run's deployment target; null leaves the run without one. */
  target?: string | null;
  mode?: Mode;
  /** Written into the project profile (and the run's profile hash) before any gate is recorded. */
  targets?: { target_id: string; os: 'windows' | 'linux' | 'macos'; label?: string }[];
  /** Content of scope/change-analysis.json (default `{}`). */
  analysis?: object;
  /** Extra files committed to the run clone. */
  repoFiles?: Record<string, string>;
}

/** This run's own G1, confirmed scope and confirmed analysis (what package and G4 require). */
function chain(id: string, dir: string, analysis: object): void {
  fs.mkdirSync(path.join(dir, 'scope'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'delivery'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'scope', 'source.json'), '{}');
  fs.writeFileSync(path.join(dir, 'scope', 'change-analysis.json'), JSON.stringify(analysis));
  fs.writeFileSync(path.join(dir, 'delivery', '01_change-summary.md'), 'summary');
  saveGate(loadRun(id), 'G1', 'PASS');
  recordConfirmation(loadRun(id), 'scope', ['scope/source.json'], 'owner', { scope_hash: loadRun(id).task.scope_hash });
  setPhaseStatus(dir, '02_analyze', 'PASS', 'test');
  recordConfirmation(loadRun(id), 'analysis', ['scope/change-analysis.json', 'delivery/01_change-summary.md'], 'owner');
}

/** A run with a verified package (G3 PASS, built, verified), ready for `stage-site` or `gate --gate G4`. */
export async function verifiedRun(o: VerifiedOptions): Promise<{ id: string; dir: string; sha: string }> {
  const { home, work } = o;
  const { id, dir } = await browserRun(home, work, ['C1', 'C2']);
  const config = {
    commands: { test: 'node gen.js', test_report: 'reports/junit.xml', package: 'node pack.js {{out}}', start_site: null, stage_start: 'node server.js {{port}}' },
    package: { required: ['package.json'], forbidden_paths: [], tree_match: [] },
  };
  const { sha } = makeRepo(path.join(dir, 'source'), {
    'shipyard.config.json': JSON.stringify(config),
    'gen.js': GEN,
    'pack.js': PACK,
    'guides/deploy-guide.md': 'guide text\n',
    ...o.repoFiles,
  });
  const run = loadRun(id);
  if (o.targets) {
    const pf = path.join(home, 'projects', 'demo', 'project-profile.json');
    fs.writeFileSync(pf, JSON.stringify({ ...JSON.parse(fs.readFileSync(pf, 'utf8')), targets: o.targets }, null, 2));
    run.task.project_profile_sha256 = sha256File(pf);
  }
  run.task.target_sha = sha;
  run.task.baseline_sha = 'b'.repeat(40);
  run.task.delivery_scope = { prs: ['PR101', 'PR102'], unmapped_commits: 0, files: 1, commit_range: 'a..b' };
  run.task.testing_scope = { prs: ['PR101', 'PR102'], unmapped_commits: 0, commit_range: 'a..b' };
  run.task.mode = o.mode ?? 'package';
  if (o.target) run.task.deployment_target_id = o.target;
  saveTask(run);
  recordConfirmation(loadRun(id), 'test-plan', ['testing/smoke-cases.json', 'delivery/02_smoke-steps.md'], 'owner', { case_ids: ['C1', 'C2'] });
  fs.writeFileSync(path.join(dir, 'testing', 'testing-env.json'), JSON.stringify({ environment: 'local' }));
  saveGate(loadRun(id), 'G2', 'PASS');
  chain(id, dir, o.analysis ?? {});
  await sy('run-tests', '--run-id', id);
  const g3 = await sy('gate', '--run-id', id, '--gate', 'G3');
  expect(g3.status, JSON.stringify(g3)).toBe('PASS');
  process.env.TEST_TGZ = writeTgz(
    path.join(work, 'pkg.tgz'),
    { 'package.json': '{"name":"x","version":"1.0.0"}\n', 'server.js': SERVER, 'assets/logo.png': PNG },
    'package/',
  );
  expect((await sy('package', '--run-id', id)).status).toBe('PASS');
  expect((await sy('verify-package', '--run-id', id)).status).toBe('PASS');
  return { id, dir, sha };
}

const step = (id: string) => ({ id, action: `do ${id}`, run: 'echo ok', expected: 'ok', stop_if: 'error' });

/** A confirmed runbook for `target` (linux, no migration command, one rehearsal line). `over` is merged at the top level. */
export function runbookFor(target: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: '1.0',
    project_id: 'demo',
    target_id: target,
    os: 'linux',
    status: 'CONFIRMED',
    backup_items: ['program'],
    migration_command: null,
    sections: { backup: [step('b1')], deploy: [step('d1')], verify: [step('v1')], rollback: [step('r1')] },
    rehearsal: ['node -e "process.exit(0)"'],
    ...over,
  };
}

/** Writes the runbook of `target`; `confirm` writes the confirm file and `rehearse` a rehearsal record, both for the current hash. */
export function putRunbook(target: string, runbook: Record<string, unknown>, o: { confirm?: boolean; rehearse?: boolean } = {}): void {
  const dir = runbookDir('demo');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${target}.json`);
  fs.writeFileSync(file, JSON.stringify(runbook, null, 2));
  const sha = sha256File(file);
  fs.rmSync(path.join(dir, `${target}.confirm.json`), { force: true });
  fs.rmSync(path.join(dir, `${target}.rehearsal.json`), { force: true });
  if (o.confirm !== false) writeJsonAtomic(path.join(dir, `${target}.confirm.json`), { runbook_sha256: sha });
  if (o.confirm !== false && o.rehearse !== false) {
    writeJsonAtomic(path.join(dir, `${target}.rehearsal.json`), { runbook_sha256: sha, run_id: 'other-run', package_fingerprint: '', at: '2026-01-01T00:00:00Z' });
  }
}

export interface AtG4Options extends VerifiedOptions {
  /** The runbook of the run's target; null writes none. Default: `runbookFor(target)`, confirmed and rehearsed. */
  runbook?: Record<string, unknown> | null;
  confirm?: boolean;
  rehearse?: boolean;
  /** Record `deployments/demo/<target>/current.json` with the run's baseline (default true). */
  baseline?: boolean;
}

/**
 * A run at G4 PASS, set up for `deploy-prep`: mode `deploy` with its workflow plan, target `prod` listed in the profile
 * (linux), the deployed baseline recorded, and a confirmed, rehearsed runbook. Each part can be switched off.
 */
export async function runAtG4(o: AtG4Options): Promise<{ id: string; dir: string; sha: string }> {
  const target = o.target === undefined ? 'prod' : o.target;
  const mode = o.mode ?? 'deploy';
  const s = await verifiedRun({ ...o, target, mode, targets: o.targets ?? [{ target_id: 'prod', os: 'linux', label: 'Production' }] });
  writeJsonAtomic(path.join(s.dir, 'workflow-plan.json'), { run_id: s.id, mode, phases: [...MODE_PLANS[mode]], plan_revision: 1, created_at: '2026-01-01T00:00:00Z' });
  const g4 = await sy('gate', '--run-id', s.id, '--gate', 'G4');
  expect(g4.status, JSON.stringify(g4)).toBe('PASS');
  if (target) {
    if (o.baseline !== false) writeJsonAtomic(path.join(deploymentsDir(), 'demo', target, 'current.json'), { sha: 'b'.repeat(40) });
    const rb = o.runbook === undefined ? runbookFor(target) : o.runbook;
    if (rb !== null) putRunbook(target, rb, { confirm: o.confirm, rehearse: o.rehearse });
  }
  return s;
}
