import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { sha256File } from '../../src/core/hash.js';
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
import { tmp } from '../helpers/project.js';

let home: string;
const saved = process.env.SHIPYARD_HOME;
beforeEach(() => {
  home = tmp('shipyard-rb-home-');
  process.env.SHIPYARD_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true });
});

const step = (id: string, run?: string) => ({ id, action: `do ${id}`, ...(run === undefined ? {} : { run }), expected: 'ok', stop_if: 'error' });
const runbook = (over: Record<string, unknown> = {}) => ({
  schema_version: '1.0',
  project_id: 'demo',
  target_id: 'prod',
  os: 'linux',
  status: 'DRAFT',
  backup_items: ['program'],
  migration_command: null,
  sections: { backup: [step('b1')], deploy: [step('d1')], verify: [step('v1')], rollback: [step('r1')] },
  rehearsal: [],
  ...over,
});
const write = (name: string, v: unknown) => {
  fs.mkdirSync(runbookDir('demo'), { recursive: true });
  fs.writeFileSync(path.join(runbookDir('demo'), name), typeof v === 'string' ? v : JSON.stringify(v));
};

test('backup_items accepts only program, config and database', () => {
  expect(Runbook.safeParse(runbook({ backup_items: ['program', 'config', 'database'] })).success).toBe(true);
  expect(Runbook.safeParse(runbook({ backup_items: ['site folder'] })).success).toBe(false);
});

test('runbookDir is projects/<id>/runbooks under the home', () => {
  expect(runbookDir('demo')).toBe(path.join(home, 'projects', 'demo', 'runbooks'));
});

test('runbookState on a missing file reports nothing', () => {
  expect(runbookState('demo', 'prod')).toMatchObject({ exists: false, confirmed: false, rehearsed: false, runbook: null });
});

test('confirmed only while the confirm hash equals the file hash', () => {
  write('prod.json', runbook());
  expect(runbookState('demo', 'prod')).toMatchObject({ exists: true, confirmed: false });
  const sha = sha256File(path.join(runbookDir('demo'), 'prod.json'));
  write('prod.confirm.json', { runbook_sha256: sha });
  const s = runbookState('demo', 'prod');
  expect(s).toMatchObject({ exists: true, confirmed: true, sha256: sha });
  expect(s.runbook?.target_id).toBe('prod');
  write('prod.json', JSON.stringify(runbook()) + ' ');
  expect(runbookState('demo', 'prod').confirmed).toBe(false);
});

test('rehearsed only when confirmed and the rehearsal hash matches', () => {
  write('prod.json', runbook());
  const sha = sha256File(path.join(runbookDir('demo'), 'prod.json'));
  write('prod.rehearsal.json', { runbook_sha256: sha });
  expect(runbookState('demo', 'prod').rehearsed).toBe(false);
  write('prod.confirm.json', { runbook_sha256: sha });
  expect(runbookState('demo', 'prod').rehearsed).toBe(true);
  write('prod.rehearsal.json', { runbook_sha256: 'other' });
  expect(runbookState('demo', 'prod').rehearsed).toBe(false);
});

test('an unreadable runbook file is not confirmed and has no parsed runbook', () => {
  write('prod.json', '{ not json');
  const sha = sha256File(path.join(runbookDir('demo'), 'prod.json'));
  write('prod.confirm.json', { runbook_sha256: sha });
  write('prod.rehearsal.json', { runbook_sha256: sha });
  expect(runbookState('demo', 'prod')).toMatchObject({ exists: true, runbook: null, confirmed: false, rehearsed: false });
});

test('findUnknown also lists a <UNKNOWN placeholder inside a command line', () => {
  expect(findUnknown({ run: "Stop-WebAppPool -Name '<UNKNOWN: app pool>'", ok: 'an UNKNOWN word alone is text' })).toEqual(['run']);
});

test('findUnknown lists JSON paths holding UNKNOWN', () => {
  expect(findUnknown({ a: 'UNKNOWN', b: [{ c: '<UNKNOWN: path>' }], d: 'x' })).toEqual(['a', 'b[0].c']);
});

test('runbookVariables lists each variable once, sorted, per place', () => {
  const rb = Runbook.parse(
    runbook({
      sections: {
        backup: [step('b1', 'cp {{package_path}} x')],
        deploy: [step('d1', 'git checkout {{sha}}'), step('d2', 'echo {{sha}}')],
        verify: [],
        rollback: [],
      },
      migration_command: 'migrate {{file}}',
      rehearsal: ['curl {{site_url}}'],
    }),
  );
  const v = runbookVariables(rb);
  expect(v.run).toEqual(['package_path', 'sha']);
  expect(v.migration).toEqual(['file']);
  expect(v.rehearsal).toEqual(['site_url']);
  expect(ALLOWED_RUN_VARS).toEqual(['sha', 'package_path', 'migrations']);
  expect(ALLOWED_REHEARSAL_VARS).toEqual(['site_url', 'package_path']);
  expect(ALLOWED_MIGRATION_VARS).toEqual(['file']);
});

test('Runbook.parse rejects an unknown os and a section that is not an array', () => {
  expect(Runbook.safeParse(runbook()).success).toBe(true);
  expect(Runbook.safeParse(runbook({ os: 'solaris' })).success).toBe(false);
  expect(Runbook.safeParse(runbook({ sections: { backup: 'x', deploy: [], verify: [], rollback: [] } })).success).toBe(false);
});
