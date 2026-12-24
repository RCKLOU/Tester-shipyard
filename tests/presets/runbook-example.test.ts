import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { bindingFingerprint, executeDecision } from '../../src/core/human.js';
import { writeJsonAtomic } from '../../src/core/store.js';
import '../../src/deploy/runbook-confirm.js';
import {
  ALLOWED_MIGRATION_VARS,
  ALLOWED_REHEARSAL_VARS,
  ALLOWED_RUN_VARS,
  Runbook,
  findUnknown,
  runbookDir,
  runbookState,
  runbookVariables,
} from '../../src/deploy/runbook.js';
import { renderSection } from '../../src/deploy/scripts.js';
import { profilePath } from '../../src/project/profile.js';
import { tmp, validDraft } from '../helpers/project.js';

vi.mock('../../src/core/tty.js', () => ({ isInteractive: vi.fn(() => true), prompt: vi.fn(async () => ''), say: vi.fn() }));

const example = path.join(import.meta.dirname, '..', '..', 'presets', 'examples', 'dotnet-webforms', 'runbook.example.json');
const read = (): Record<string, unknown> => JSON.parse(fs.readFileSync(example, 'utf8')) as Record<string, unknown>;

/** Every `<UNKNOWN: …>` replaced by a plain value, as a person would fill it. */
function fill(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(/<UNKNOWN:[^>]*>/g, 'filled');
  if (Array.isArray(value)) return value.map(fill);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v)]));
  return value;
}

let home: string;
const saved = process.env.SHIPYARD_HOME;
beforeEach(() => {
  home = tmp('shipyard-rbex-');
  process.env.SHIPYARD_HOME = home;
  writeJsonAtomic(profilePath('demo'), { ...validDraft(path.join(home, 'repo')), status: 'APPROVED', targets: [{ target_id: 'prod', os: 'windows' }] });
});
afterEach(() => {
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true });
});

test('the example is a windows runbook draft and names what a person must fill', () => {
  // target_id must be a safe token, so the schema check runs with it set; the placeholder itself is checked below.
  const rb = Runbook.parse({ ...read(), target_id: 'prod' });
  expect(rb).toMatchObject({ os: 'windows', status: 'DRAFT', backup_items: ['program', 'config', 'database'] });
  expect(rb.migration_command).toContain('-b');
  expect(rb.migration_command).toContain('-f 65001');
  const unknown = findUnknown(read());
  for (const p of ['project_id', 'target_id', 'migration_command']) expect(unknown).toContain(p);
});

test('the example uses only the variables runbook-confirm allows', () => {
  const v = runbookVariables(Runbook.parse({ ...read(), target_id: 'prod' }));
  for (const n of v.run) expect(ALLOWED_RUN_VARS).toContain(n);
  for (const n of v.rehearsal) expect(ALLOWED_REHEARSAL_VARS).toContain(n);
  expect(v.migration).toEqual([...ALLOWED_MIGRATION_VARS]);
});

test('every section of the filled example renders as a PowerShell script', () => {
  const rb = Runbook.parse(fill(read()));
  const vars = { sha: 'a'.repeat(40), package_path: 'package', migrations: { 'day-before': null, before: 'm-before.ps1', after: 'm-after.ps1', rollback: 'm-rollback.ps1' } };
  for (const s of ['backup', 'deploy', 'verify', 'rollback'] as const) expect(() => renderSection('windows', s, rb.sections[s], vars, 'en')).not.toThrow();
});

test('the example, once filled, passes runbook-confirm', async () => {
  const filled = { ...(fill(read()) as Record<string, unknown>), project_id: 'demo', target_id: 'prod' };
  fs.mkdirSync(runbookDir('demo'), { recursive: true });
  fs.writeFileSync(path.join(runbookDir('demo'), 'prod.json'), JSON.stringify(filled, null, 2));
  const args = { _: [] as string[], 'project-id': 'demo', 'target-id': 'prod' };
  const r = await executeDecision('runbook-confirm', args, 'Alice', bindingFingerprint('runbook-confirm', args));
  expect(r.blocked).toBeUndefined();
  expect(runbookState('demo', 'prod').confirmed).toBe(true);
});

test('the example as shipped does not pass runbook-confirm', async () => {
  const draft = { ...read(), project_id: 'demo', target_id: 'prod' };
  fs.mkdirSync(runbookDir('demo'), { recursive: true });
  fs.writeFileSync(path.join(runbookDir('demo'), 'prod.json'), JSON.stringify(draft, null, 2));
  const args = { _: [] as string[], 'project-id': 'demo', 'target-id': 'prod' };
  expect(await executeDecision('runbook-confirm', args, 'Alice', bindingFingerprint('runbook-confirm', args))).toEqual({ blocked: 'RUNBOOK_UNKNOWN_FIELDS' });
});
