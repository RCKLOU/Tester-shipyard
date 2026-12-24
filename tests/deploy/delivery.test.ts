import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { MigrationOrder, MigrationOrderFile } from '../../src/analyze/pr-fields.js';
import { git, gitBlob } from '../../src/core/git.js';
import { treeFingerprint } from '../../src/core/hash.js';
import type { Run } from '../../src/core/run.js';
import { deliveriesDir } from '../../src/core/store.js';
import { deliveryDir, deliveryFingerprint, writeDelivery } from '../../src/deploy/delivery.js';
import type { DeliveryDocInput } from '../../src/deploy/docs.js';
import type { Runbook, TargetOs } from '../../src/deploy/runbook.js';
import { tmp } from '../helpers/project.js';
import { makeRepo } from '../helpers/repo.js';

let home: string;
let work: string;
const saved = process.env.SHIPYARD_HOME;
beforeEach(() => {
  home = tmp('shipyard-dlv-home-');
  work = tmp('shipyard-dlv-work-');
  process.env.SHIPYARD_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const step = (id: string, over: Record<string, unknown> = {}) => ({ id, action: `do ${id}`, expected: `expected ${id}`, stop_if: `stop ${id}`, ...over });
const runbook = (os: TargetOs, over: Partial<Runbook> = {}): Runbook => ({
  schema_version: '1.0',
  project_id: 'demo',
  target_id: 'prod',
  os,
  status: 'CONFIRMED',
  backup_items: ['program'],
  migration_command: 'sqlcmd -i {{file}}',
  sections: {
    backup: [step('b1')],
    deploy: [step('d1', { run: 'echo {{package_path}}' })],
    verify: [step('v1')],
    rollback: [step('r1')],
  },
  rehearsal: [],
  ...over,
});

const UTF16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('SELECT 1;\r\n', 'utf16le')]);

const entry = (seq: number, name: string, p: string, group: string): MigrationOrderFile => ({
  seq,
  name,
  path: p,
  pr: '12',
  group,
  timing: group,
  role: group === 'rollback' ? 'rollback' : 'apply',
  order_label: '',
  timing_text: '',
  by_name: false,
});

interface Fixture {
  run: Run;
  order: MigrationOrder;
  docs: DeliveryDocInput;
  repoDir: string;
}

function fixture(opts: { dayBefore?: boolean } = {}): Fixture {
  const runDir = path.join(work, 'run');
  const repoDir = path.join(runDir, 'source');
  const { sha } = makeRepo(repoDir, { 'README.md': 'x\n', 'db/before.sql': 'SELECT 1;\n', 'db/after.sql': 'SELECT 3;\n', 'db/rb.sql': 'SELECT 4;\n', 'db/day.sql': 'SELECT 5;\n' });
  fs.writeFileSync(path.join(repoDir, 'db', 'utf16.sql'), UTF16);
  git(['add', '-A'], repoDir);
  git(['commit', '-q', '-m', 'utf16'], repoDir);
  const target = git(['rev-parse', 'HEAD'], repoDir).out[0]!;
  expect(target).not.toBe(sha);

  const tree = path.join(runDir, 'artifacts', 'package-tree');
  fs.mkdirSync(path.join(tree, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(tree, 'bin', 'app.dll'), Buffer.from([1, 2, 3, 0, 4]));
  fs.writeFileSync(path.join(tree, 'index.html'), '<p>hi</p>\n');
  const fp = treeFingerprint(tree, []);
  fs.writeFileSync(
    path.join(runDir, 'artifacts', 'package-manifest.json'),
    JSON.stringify({ files: fp.files, fingerprint: fp.fingerprint, target_sha: target, baseline_sha: sha, created_at: 'now' }),
  );
  fs.mkdirSync(path.join(runDir, 'delivery'), { recursive: true });
  fs.writeFileSync(path.join(runDir, 'delivery', '01_change-summary.md'), 'summary\n');
  fs.writeFileSync(path.join(runDir, 'delivery', '02_smoke-steps.md'), 'smoke\n');

  const before = '02_before.sql';
  const files = [
    ...(opts.dayBefore ? [entry(1, '01_day.sql', 'db/day.sql', 'daybefore')] : []),
    entry(2, before, 'db/before.sql', 'before'),
    entry(3, '03_utf16.sql', 'db/utf16.sql', 'before'),
    entry(4, '04_after.sql', 'db/after.sql', 'after'),
  ];
  const order: MigrationOrder = { files, rollback: [entry(1, 'R01_rb.sql', 'db/rb.sql', 'rollback')], skipped: [], by_name: [], collisions: [] };

  const run = {
    dir: runDir,
    task: { run_id: 'run-1', project_id: 'demo', target_sha: target, baseline_sha: sha },
    state: {},
    project: {},
  } as unknown as Run;
  const docs: DeliveryDocInput = {
    locale: 'en',
    project: 'demo',
    runId: 'run-1',
    targetId: 'prod',
    targetLabel: 'Production',
    baselineShort: sha.slice(0, 8),
    targetShort: target.slice(0, 8),
    prs: ['12'],
    acceptance: { '12': [{ role: 'admin', page: '/a', action: 'view', expected: 'ok', writes: 'no' }] },
    runbook: runbook('linux'),
    rehearsed: true,
    scripts: [],
    migrationBatches: [],
    rollbackCount: 0,
    configKeys: [],
    packageFingerprint: fp.fingerprint,
  };
  return { run, order, docs, repoDir };
}

const ctx = (f: Fixture, os: TargetOs, rb: Runbook = runbook(os)) => ({
  runbook: rb,
  rehearsed: true,
  os,
  order: f.order,
  docs: { ...f.docs, runbook: rb },
  checklistExtra: [],
});
const names = (dir: string): string[] => fs.readdirSync(dir).sort();
const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return (e as { code: string }).code;
  }
  return '';
};

describe('writeDelivery layout', () => {
  test('linux target writes .sh scripts; empty day-before batch is skipped', () => {
    const f = fixture();
    const r = writeDelivery(f.run, ctx(f, 'linux'));
    expect(r.dir).toBe(deliveryDir(f.run));
    expect(r.dir).toBe(path.join(deliveriesDir(), 'shipyard-oss_demo_run-1'));
    expect(names(r.dir)).toEqual(
      ['01_change-summary.md', '02_smoke-steps.md', '03_deploy-and-rollback.md', '04_production-checklist.md', '05_recovery-plan.md', 'delivery-manifest.json', 'manifest.json', 'migrations', 'package', 'scripts'].sort(),
    );
    expect(names(path.join(r.dir, 'scripts'))).toEqual(
      ['00_verify-package.sh', '10_backup.sh', '30_migrations-before.sh', '40_deploy.sh', '50_migrations-after.sh', '60_verify.sh', '90_rollback.sh', '91_migrations-rollback.sh', 'verify-checklist.template.json'].sort(),
    );
    expect(r.scripts).toContain('30_migrations-before.sh');
    expect(r.migrationFiles).toBe(3);
    expect(r.rollbackFiles).toBe(1);
    expect(r.superseded).toBeNull();
    const deploy = fs.readFileSync(path.join(r.dir, 'scripts', '40_deploy.sh'), 'utf8');
    expect(deploy.startsWith('#!/usr/bin/env bash\nset -euo pipefail')).toBe(true);
    expect(names(path.join(r.dir, 'package'))).toEqual(['bin', 'index.html']);
    expect(names(path.join(r.dir, 'migrations'))).toEqual(['after', 'before', 'rollback']);
  });

  test('windows target writes .ps1 scripts and a day-before batch when present', () => {
    const f = fixture({ dayBefore: true });
    const r = writeDelivery(f.run, ctx(f, 'windows'));
    expect(names(path.join(r.dir, 'scripts'))).toContain('20_migrations-day-before.ps1');
    expect(names(path.join(r.dir, 'scripts')).filter((n) => n.endsWith('.sh'))).toEqual([]);
    const ps = fs.readFileSync(path.join(r.dir, 'scripts', '10_backup.ps1'));
    expect([...ps.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(fs.existsSync(path.join(r.dir, 'migrations', 'day-before', '01_day.sql'))).toBe(true);
  });

  test('00_verify-package lists every file except itself, the manifest and logs', () => {
    const f = fixture();
    const r = writeDelivery(f.run, ctx(f, 'linux'));
    const text = fs.readFileSync(path.join(r.dir, 'scripts', '00_verify-package.sh'), 'utf8');
    expect(text).toContain("'03_deploy-and-rollback.md'");
    expect(text).toContain("'package/index.html'");
    expect(text).toContain("'migrations/before/02_before.sql'");
    expect(text).not.toContain("'scripts/00_verify-package.sh'");
    expect(text).not.toContain("'delivery-manifest.json'");
    expect(text).not.toContain("'logs/");
  });

  test('delivery-manifest.json follows Decision 8', () => {
    const f = fixture();
    const r = writeDelivery(f.run, ctx(f, 'linux'));
    const m = JSON.parse(fs.readFileSync(path.join(r.dir, 'delivery-manifest.json'), 'utf8'));
    expect(m.run_id).toBe('run-1');
    expect(m.target_id).toBe('prod');
    expect(m.algorithm).toBe('sha256 over sorted "path<TAB>sha256" lines');
    expect(m.excluded).toEqual(['delivery-manifest.json']);
    expect(m.fingerprint).toBe(r.fingerprint);
    expect(m.fingerprint).toBe(deliveryFingerprint(r.dir)!.fingerprint);
    expect(m.files.some((x: { path: string }) => x.path === 'scripts/00_verify-package.sh')).toBe(true);
  });
});

describe('deliveryFingerprint', () => {
  test('stable, sensitive to bytes, blind to logs/, null for a missing folder', () => {
    const f = fixture();
    const r = writeDelivery(f.run, ctx(f, 'linux'));
    const a = deliveryFingerprint(r.dir)!;
    expect(deliveryFingerprint(r.dir)!.fingerprint).toBe(a.fingerprint);
    fs.mkdirSync(path.join(r.dir, 'logs'));
    fs.writeFileSync(path.join(r.dir, 'logs', 'x.log'), 'run\n');
    expect(deliveryFingerprint(r.dir)!.fingerprint).toBe(a.fingerprint);
    fs.appendFileSync(path.join(r.dir, '03_deploy-and-rollback.md'), ' ');
    expect(deliveryFingerprint(r.dir)!.fingerprint).not.toBe(a.fingerprint);
    expect(deliveryFingerprint(path.join(work, 'nope'))).toBeNull();
  });
});

describe('migrations', () => {
  test('files are byte-identical to the git blob, including a UTF-16 BOM file', () => {
    const f = fixture();
    const r = writeDelivery(f.run, ctx(f, 'linux'));
    const sha = f.run.task.target_sha!;
    const got = fs.readFileSync(path.join(r.dir, 'migrations', 'before', '03_utf16.sql'));
    expect(Buffer.compare(got, UTF16)).toBe(0);
    expect(Buffer.compare(got, gitBlob(f.repoDir, sha, 'db/utf16.sql'))).toBe(0);
    expect(fs.readFileSync(path.join(r.dir, 'migrations', 'rollback', 'R01_rb.sql'), 'utf8')).toBe('SELECT 4;\n');
  });

  test('an unsafe name throws and leaves the earlier delivery untouched', () => {
    const f = fixture();
    const first = writeDelivery(f.run, ctx(f, 'linux'));
    const before = deliveryFingerprint(first.dir)!.fingerprint;
    f.order.files[0]!.name = 'bad name;x.sql';
    expect(codeOf(() => writeDelivery(f.run, ctx(f, 'linux')))).toBe('MIGRATION_NAME_UNSAFE');
    expect(deliveryFingerprint(first.dir)!.fingerprint).toBe(before);
    expect(fs.readdirSync(deliveriesDir())).toEqual(['shipyard-oss_demo_run-1']);
  });
});

describe('swap and guards', () => {
  test('no target commit fails closed', () => {
    const f = fixture();
    (f.run.task as { target_sha: string | null }).target_sha = null;
    expect(codeOf(() => writeDelivery(f.run, ctx(f, 'linux')))).toBe('DELIVERY_NO_TARGET_SHA');
    expect(fs.existsSync(deliveryDir(f.run))).toBe(false);
  });

  test('a manifest built for another commit fails closed', () => {
    const f = fixture();
    const mp = path.join(f.run.dir, 'artifacts', 'package-manifest.json');
    const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
    m.target_sha = 'f'.repeat(40);
    fs.writeFileSync(mp, JSON.stringify(m));
    expect(codeOf(() => writeDelivery(f.run, ctx(f, 'linux')))).toBe('DELIVERY_NO_TARGET_SHA');
  });

  test('an unknown migration group fails', () => {
    const f = fixture();
    f.order.files[0]!.group = 'weird';
    expect(codeOf(() => writeDelivery(f.run, ctx(f, 'linux')))).toBe('DELIVERY_DOC_INPUT');
  });

  test('migration files without migration_command fail', () => {
    const f = fixture();
    expect(codeOf(() => writeDelivery(f.run, ctx(f, 'linux', runbook('linux', { migration_command: null }))))).toBe('DELIVERY_DOC_INPUT');
    expect(fs.existsSync(deliveryDir(f.run))).toBe(false);
  });

  test('a second call renames the first folder aside', () => {
    const f = fixture();
    const a = writeDelivery(f.run, ctx(f, 'linux'));
    const b = writeDelivery(f.run, ctx(f, 'linux'));
    expect(b.superseded).toMatch(/\.superseded-\d{14}$/);
    expect(fs.existsSync(b.superseded!)).toBe(true);
    expect(path.dirname(b.superseded!)).toBe(path.dirname(a.dir));
    expect(b.dir).toBe(a.dir);
  });

  test('a tampered package tree throws DELIVERY_PACKAGE_MISMATCH', () => {
    const f = fixture();
    fs.appendFileSync(path.join(f.run.dir, 'artifacts', 'package-tree', 'index.html'), 'x');
    expect(codeOf(() => writeDelivery(f.run, ctx(f, 'linux')))).toBe('DELIVERY_PACKAGE_MISMATCH');
    expect(fs.existsSync(deliveryDir(f.run))).toBe(false);
  });

  test('a secret in a runbook action throws DELIVERY_SECRET_FOUND', () => {
    const f = fixture();
    const key = ['-----BEGIN RSA', 'PRIVATE KEY-----'].join(' ');
    const rb = runbook('linux');
    rb.sections.backup = [step('b1', { action: `use ${key}` })];
    expect(codeOf(() => writeDelivery(f.run, ctx(f, 'linux', rb)))).toBe('DELIVERY_SECRET_FOUND');
    expect(fs.existsSync(deliveryDir(f.run))).toBe(false);
    expect(fs.readdirSync(deliveriesDir())).toEqual([]);
  });
});
