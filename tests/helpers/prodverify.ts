import fs from 'node:fs';
import path from 'node:path';
import { loadRun, saveTask, type Run } from '../../src/core/run.js';
import { browserRun } from './browser.js';
import { makeRepo } from './repo.js';

export interface PrFixture {
  /** Acceptance table rows: [role, page, action, expected, writes]. */
  rows?: string[][];
  postDeploy?: string;
  files?: string[];
}

export function prBody(p: PrFixture): string {
  const rows = p.rows ?? [];
  return [
    '## Deployment',
    'Database: None',
    'Config: None',
    'Depends on: None',
    'Outside the app: None',
    rows.length > 0 ? 'Acceptance:' : 'Acceptance: None',
    ...(rows.length > 0 ? ['| Role | Page | Action | Expected | Writes data |', '|---|---|---|---|---|', ...rows.map((r) => `| ${r.join(' | ')} |`)] : []),
    `Post-deploy checks: ${p.postDeploy ?? 'None'}`,
  ].join('\n');
}

/**
 * A run in `status` with a `source/` repo of `files`, a scope of `prs` (keyed `PR<n>`) and imported PR details.
 * `config` is committed as shipyard.config.json (commands.test is always set).
 */
export async function prodRun(
  home: string,
  work: string,
  o: { files: Record<string, string>; config?: object; prs: Record<string, PrFixture>; status?: string },
): Promise<{ id: string; dir: string; run: Run }> {
  const s = await browserRun(home, work, [], false);
  const cfg = JSON.stringify({ commands: { test: 'npm test' }, ...(o.config ?? {}) });
  makeRepo(path.join(s.dir, 'source'), { 'shipyard.config.json': cfg, ...o.files });
  fs.mkdirSync(path.join(s.dir, 'scope'), { recursive: true });
  const names = Object.keys(o.prs);
  fs.writeFileSync(
    path.join(s.dir, 'scope', 'source.json'),
    JSON.stringify({
      prs: names.map((pr) => ({ pr, number: Number(pr.replace(/\D/g, '')), title: pr, merge_commit: 'x', merged_at: null, commits: [], files: o.prs[pr]!.files ?? [] })),
    }),
  );
  fs.writeFileSync(
    path.join(s.dir, 'scope', 'pr-details.json'),
    JSON.stringify({ prs: names.map((pr) => ({ pr, title: pr, state: 'MERGED', body: prBody(o.prs[pr]!), base: 'main', merged_at: '2026-01-02T03:04:05Z' })) }),
  );
  const run = loadRun(s.id);
  run.task.testing_scope = { prs: names, unmapped_commits: 0, commit_range: 'a..b' };
  saveTask(run);
  const sf = path.join(s.dir, 'state.json');
  fs.writeFileSync(sf, JSON.stringify({ ...JSON.parse(fs.readFileSync(sf, 'utf8')), status: o.status ?? 'DEPLOYED_PENDING_VERIFY' }, null, 2));
  return { id: s.id, dir: s.dir, run: loadRun(s.id) };
}
