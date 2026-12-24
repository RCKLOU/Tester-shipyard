import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { runMain } from '../../src/cli.js';
import { bindingFingerprint, executeDecision } from '../../src/core/human.js';
import { fingerprintHash, knowledgePath } from '../../src/project/knowledge.js';
import { writeJsonAtomic } from '../../src/core/store.js';
import * as tty from '../../src/core/tty.js';
import { runbookDir, runbookState } from '../../src/deploy/runbook.js';
import { profilePath } from '../../src/project/profile.js';
import { json, tmp, validDraft } from '../helpers/project.js';

vi.mock('../../src/core/tty.js', () => ({
  isInteractive: vi.fn(() => true),
  prompt: vi.fn(async () => ''),
  say: vi.fn(),
}));
const isInteractive = vi.mocked(tty.isInteractive);
const promptMock = vi.mocked(tty.prompt);

let home: string;
const saved = process.env.SHIPYARD_HOME;
beforeEach(() => {
  home = tmp('shipyard-rbcmd-');
  process.env.SHIPYARD_HOME = home;
  isInteractive.mockReturnValue(true);
  promptMock.mockReset();
  writeJsonAtomic(profilePath('demo'), {
    ...validDraft(path.join(home, 'repo-placeholder')),
    status: 'APPROVED',
    targets: [{ target_id: 'prod', os: 'linux' }],
  });
});
afterEach(() => {
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true });
});

const ARGS = { _: [] as string[], 'project-id': 'demo', 'target-id': 'prod' };
const draft = () => runMain(['runbook-draft', '--project-id', 'demo', '--target-id', 'prod']);
const file = () => path.join(runbookDir('demo'), 'prod.json');
const step = (id: string, run = 'echo ok') => ({ id, action: `do ${id}`, run, expected: 'ok', stop_if: 'error' });
const filled = (over: Record<string, unknown> = {}) => ({
  schema_version: '1.0',
  project_id: 'demo',
  target_id: 'prod',
  os: 'linux',
  status: 'DRAFT',
  backup_items: ['program', 'config'],
  migration_command: null,
  sections: { backup: [step('b1')], deploy: [step('d1')], verify: [step('v1')], rollback: [step('r1')] },
  rehearsal: [],
  ...over,
});
const put = (rb: unknown) => fs.writeFileSync(file(), JSON.stringify(rb, null, 2));
const confirm = () => executeDecision('runbook-confirm', ARGS, 'Alice', bindingFingerprint('runbook-confirm', ARGS));

test('runbook-draft writes a DRAFT and returns NEED_USER with unknown_fields', async () => {
  const r = await draft();
  const out = json(r.stdout);
  expect(r.code).toBe(2);
  expect(out.status).toBe('NEED_USER');
  expect(out.unknown_fields).toContain('sections.deploy[0].action');
  const rb = JSON.parse(fs.readFileSync(file(), 'utf8'));
  expect(rb).toMatchObject({ status: 'DRAFT', os: 'linux', backup_items: ['program', 'config'], migration_command: null, rehearsal: [] });
});

test('runbook-draft for a target not in the profile is BLOCKED UNKNOWN_TARGET', async () => {
  const r = await runMain(['runbook-draft', '--project-id', 'demo', '--target-id', 'nope']);
  expect(r.code).toBe(3);
  expect(json(r.stdout).reasons[0]).toContain('UNKNOWN_TARGET');
});

test('runbook-draft twice leaves one .bak.json', async () => {
  await draft();
  await draft();
  const baks = fs.readdirSync(runbookDir('demo')).filter((f) => f.endsWith('.bak.json'));
  expect(baks).toHaveLength(1);
  expect(baks[0]).toMatch(/^prod\.\d{14}\.bak\.json$/);
});

test('runbook-confirm called directly is BLOCKED HUMAN_TTY_REQUIRED', async () => {
  const r = await runMain(['runbook-confirm', '--project-id', 'demo', '--target-id', 'prod']);
  expect(r.code).toBe(3);
  expect(json(r.stdout).reasons).toEqual(['HUMAN_TTY_REQUIRED']);
});

test('request runbook-confirm without a file is RUNBOOK_NOT_FOUND', async () => {
  const r = await runMain(['request', 'runbook-confirm', '--project-id', 'demo', '--target-id', 'prod']);
  expect(json(r.stdout)).toMatchObject({ status: 'ERROR', code: 'RUNBOOK_NOT_FOUND' });
});

test('the executor refuses a runbook that still has UNKNOWN', async () => {
  await draft();
  expect(await confirm()).toEqual({ blocked: 'RUNBOOK_UNKNOWN_FIELDS' });
});

test('the executor refuses a secret in the file', async () => {
  await draft();
  put(filled({ sections: { ...filled().sections, deploy: [step('d1', 'deploy --password=hunter2x')] } }));
  expect(await confirm()).toEqual({ blocked: 'RUNBOOK_SECRET_FOUND' });
});

test('the executor refuses an unknown variable in a run line', async () => {
  await draft();
  put(filled({ sections: { ...filled().sections, deploy: [step('d1', 'cp {{pakage_path}} /srv')] } }));
  expect(await confirm()).toEqual({ blocked: 'RUNBOOK_VARIABLE_UNKNOWN' });
});

test('the executor refuses {{sha}} in migration_command', async () => {
  await draft();
  put(filled({ migration_command: 'migrate {{sha}}' }));
  expect(await confirm()).toEqual({ blocked: 'RUNBOOK_VARIABLE_UNKNOWN' });
});

test('the executor refuses an os that differs from the target', async () => {
  await draft();
  put(filled({ os: 'windows' }));
  expect(await confirm()).toEqual({ blocked: 'RUNBOOK_OS_MISMATCH' });
});

test('a valid runbook is confirmed; a later edit un-confirms it', async () => {
  await draft();
  put(filled({ migration_command: 'migrate {{file}}' }));
  const r = await confirm();
  expect(r.blocked).toBeUndefined();
  expect(runbookState('demo', 'prod').confirmed).toBe(true);
  const rb = JSON.parse(fs.readFileSync(file(), 'utf8'));
  expect(rb.status).toBe('CONFIRMED');
  const c = JSON.parse(fs.readFileSync(path.join(runbookDir('demo'), 'prod.confirm.json'), 'utf8'));
  expect(c).toMatchObject({ confirmed_by: 'Alice', runbook_sha256: runbookState('demo', 'prod').sha256 });
  fs.appendFileSync(file(), '\n');
  expect(runbookState('demo', 'prod').confirmed).toBe(false);
});

test('a runbook that changes between request and approve is REQUEST_STALE', async () => {
  await draft();
  put(filled());
  const req = json((await runMain(['request', 'runbook-confirm', '--project-id', 'demo', '--target-id', 'prod'])).stdout);
  expect(req.status).toBe('NEED_USER');
  put(filled({ backup_items: ['program', 'config', 'extra'] }));
  const r = await runMain(['approve', req.code]);
  expect(json(r.stdout).reasons).toEqual(['REQUEST_STALE']);
});

test('confirmed knowledge with a db-migration file adds the database backup and a migration command', async () => {
  const files = { 'db/001.sql': { category: 'db-migration', hash: 'h1' } };
  const fingerprint = fingerprintHash(files as never);
  writeJsonAtomic(knowledgePath('demo'), {
    schema_version: '1.0', project_id: 'demo', status: 'CONFIRMED', head: 'a'.repeat(40), source: 'x',
    discovered_at: '2026-01-01T00:00:00Z', previous_confirmed_head: null, files, fingerprint,
    confirmation: { approved_by: 'Alice', confirmed_at: '2026-01-01T00:00:00Z', fingerprint, note: '' },
  });
  await draft();
  const rb = JSON.parse(fs.readFileSync(file(), 'utf8'));
  expect(rb.backup_items).toEqual(['program', 'config', 'database']);
  expect(rb.migration_command).toBe('UNKNOWN');
});

test('runbook-draft on a profile that is not APPROVED is BLOCKED PROFILE_NOT_APPROVED', async () => {
  writeJsonAtomic(profilePath('demo'), { ...validDraft(path.join(home, 'r')), targets: [{ target_id: 'prod', os: 'linux' }] });
  const r = await draft();
  expect(r.code).toBe(3);
  expect(json(r.stdout).reasons[0]).toContain('PROFILE_NOT_APPROVED');
});

test('the executor blocks RUNBOOK_INVALID for a file that is not a runbook', async () => {
  await draft();
  fs.writeFileSync(file(), '{ not json');
  expect(await confirm()).toEqual({ blocked: 'RUNBOOK_INVALID' });
});

test('request then approve (TTY mocked) confirms a valid runbook through the real route', async () => {
  await draft();
  put(filled());
  const req = json((await runMain(['request', 'runbook-confirm', '--project-id', 'demo', '--target-id', 'prod'])).stdout);
  promptMock.mockResolvedValueOnce(req.fingerprint8).mockResolvedValueOnce('Alice');
  const r = json((await runMain(['approve', req.code])).stdout);
  expect(r).toMatchObject({ status: 'DONE', decision: 'runbook-confirm', approved_by: 'Alice' });
  expect(runbookState('demo', 'prod').confirmed).toBe(true);
});

test('the executor refuses a migration_command without {{file}}', async () => {
  await draft();
  put(filled({ migration_command: 'migrate-all' }));
  expect(await confirm()).toEqual({ blocked: 'RUNBOOK_MIGRATION_NO_FILE' });
  expect(runbookState('demo', 'prod').confirmed).toBe(false);
});

test('a null migration_command still confirms', async () => {
  await draft();
  put(filled({ migration_command: null }));
  expect((await confirm()).blocked).toBeUndefined();
});
