import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { runMain } from '../../src/cli.js';
import { recordConfirmation } from '../../src/core/gates.js';
import { sha256Text } from '../../src/core/hash.js';
import { loadRun, saveTask } from '../../src/core/run.js';
import { discover, json, validDraft, writeDraft } from './project.js';
import { makeOrigin } from './repo.js';

export const TARGET_SHA = 'a'.repeat(40);

/**
 * Port of `New-BrowserResults`: writes `<runDir>/browser/<session>/results.json`.
 * Case `i` of `caseIds` belongs to `PR<101+i>`; the first `failed` cases get verdict FAIL, the rest PASS.
 */
export function fakeResults(
  runDir: string,
  session: string,
  opts: { headed: boolean; failed?: number; caseIds: string[]; packageSha?: string },
): void {
  const dir = path.join(runDir, 'browser', session);
  fs.mkdirSync(dir, { recursive: true });
  const failed = opts.failed ?? 0;
  const cases = opts.caseIds.map((id, i) => ({
    case: id,
    pr: `PR${101 + i}`,
    role: 'clerk',
    item: `item ${id}`,
    path: '/list',
    verdict: i < failed ? 'FAIL' : 'PASS',
    observed: i < failed ? 'assertion failed: not visible: #t' : '1 assertion(s) passed',
    steps: 2,
  }));
  fs.writeFileSync(
    path.join(dir, 'results.json'),
    JSON.stringify({
      run_id: path.basename(runDir),
      session,
      headed: opts.headed,
      mode: 'test',
      playwright_version: '1.0.0-test',
      browser: 'chromium 1.0',
      package_sha256: opts.packageSha ?? '',
      started_at: '2026-01-02T03:04:05Z',
      ended_at: '2026-01-02T03:05:05Z',
      cases,
    }),
  );
}

/**
 * A run with a smoke plan of `caseIds` and, when `confirm` is true, a person's confirmation of that plan.
 * Skips acquire and analyze: the confirmation is recorded through the core, bound to the same files.
 */
export async function browserRun(home: string, work: string, caseIds: string[], confirm = true): Promise<{ id: string; dir: string }> {
  const { origin } = makeOrigin(work, [{ pr: 101, style: 'merge', files: { 'src/a.js': 'a\n' } }]);
  await discover('demo', origin);
  await runMain(['init', '--project-id', 'demo', '--draft', writeDraft(work, validDraft(origin))]);
  const pf = path.join(home, 'projects', 'demo', 'project-profile.json');
  fs.writeFileSync(pf, JSON.stringify({ ...JSON.parse(fs.readFileSync(pf, 'utf8')), status: 'APPROVED', approved_by: 'Alice', repo_config_sha256: sha256Text('x') }, null, 2));
  const id = json((await runMain(['new', '--project-id', 'demo', '--mode', 'prepare'])).stdout).run_id as string;
  const run = loadRun(id);
  run.task.target_sha = TARGET_SHA;
  saveTask(run);
  fs.mkdirSync(path.join(run.dir, 'testing'), { recursive: true });
  fs.mkdirSync(path.join(run.dir, 'delivery'), { recursive: true });
  fs.writeFileSync(path.join(run.dir, 'testing', 'smoke-cases.json'), JSON.stringify({ cases: caseIds.map((c) => ({ id: c })) }));
  fs.writeFileSync(path.join(run.dir, 'delivery', '02_smoke-steps.md'), 'steps\n');
  if (confirm) {
    recordConfirmation(loadRun(id), 'test-plan', ['testing/smoke-cases.json', 'delivery/02_smoke-steps.md'], 'owner', { case_ids: caseIds });
  }
  return { id, dir: run.dir };
}

/** True when the Playwright Chromium build is installed (npx playwright install chromium). */
export function hasChromium(): boolean {
  try {
    return fs.existsSync(chromium.executablePath());
  } catch {
    return false;
  }
}
