import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runMain } from '../../src/cli.js';
import { makeRepo } from './repo.js';

export const json = (s: string) => JSON.parse(s);

export function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function makeNodeRepo(dir: string, extra: Record<string, string> = {}) {
  return makeRepo(dir, {
    'package.json': JSON.stringify({ name: 'fixture', scripts: { test: 'vitest run --reporter=junit' } }),
    'src/index.js': 'export {};\n',
    ...extra,
  });
}

/** A fully filled draft. `over` is shallow-merged at the top level. */
export function validDraft(repo: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: '1.0',
    project_id: 'demo',
    status: 'DRAFT',
    preset: 'node',
    platform: { kind: 'github', repo_url: repo, branch: 'main' },
    environments: [{ name: 'local', base_url: 'http://localhost:3000', production: false, data_class: 'synthetic' }],
    testing: { environment_name: 'local', evidence_max_age_hours: 72, require_browser_smoke: true },
    repo_config_sha256: 'pending',
    ...over,
  };
}

export function writeDraft(dir: string, draft: Record<string, unknown>): string {
  const p = path.join(dir, 'draft.json');
  fs.writeFileSync(p, JSON.stringify(draft, null, 2));
  return p;
}

export async function discover(id: string, repo: string, branch = 'main') {
  return json((await runMain(['discover', '--project-id', id, '--repo-url', repo, '--branch', branch])).stdout);
}
