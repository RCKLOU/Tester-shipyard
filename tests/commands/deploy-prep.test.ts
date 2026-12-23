import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { runMain } from '../../src/cli.js';
import { gateValid, saveGate } from '../../src/core/gates.js';
import { loadRun } from '../../src/core/run.js';
import { deploymentsDir, projectDir, writeJsonAtomic } from '../../src/core/store.js';
import { migrationOrderSha } from '../../src/deploy/approval-binding.js';
import { deliveryDir, deliveryFingerprint } from '../../src/deploy/delivery.js';
import { runbookState } from '../../src/deploy/runbook.js';
import { t } from '../../src/i18n/index.js';
import { discoveryDir } from '../../src/project/profile.js';
import { putRunbook, runAtG4, runbookFor, type AtG4Options } from '../helpers/delivery.js';
import { json, tmp } from '../helpers/project.js';

let home: string;
let work: string;
const saved = process.env.SHIPYARD_HOME;

beforeEach(() => {
  home = tmp('shipyard-dp-home-');
  work = tmp('shipyard-dp-work-');
  process.env.SHIPYARD_HOME = home;
});
afterEach(() => {
  delete process.env.TEST_TGZ;
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const prep = async (id: string) => {
  const out = await runMain(['deploy-prep', '--run-id', id]);
  return { code: out.code, r: json(out.stdout) };
};
const reasons = (r: { reasons?: string[] }): string => (r.reasons ?? []).join('\n');
const at = (o: Partial<AtG4Options> = {}) => runAtG4({ home, work, ...o });
const state = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
const writeAnalysis = (dir: string, analysis: object) => fs.writeFileSync(path.join(dir, 'scope', 'change-analysis.json'), JSON.stringify(analysis));

const order = (files: object[] = [], extra: object = {}) => ({ files, rollback: [], skipped: [], by_name: [], collisions: [], ...extra });
const file = (name: string, group: string) => ({
  seq: 1,
  name,
  path: `db/${name}`,
  pr: 'PR101',
  group,
  timing: group,
  role: 'apply',
  order_label: '',
  timing_text: '',
  by_name: false,
});

async function expectStop(id: string, dir: string, status: 'BLOCKED' | 'NEED_USER', code: string): Promise<{ reasons?: string[] }> {
  const { code: exit, r } = await prep(id);
  expect(r.status, JSON.stringify(r)).toBe(status);
  expect(exit).toBe(status === 'BLOCKED' ? 3 : 2);
  expect(reasons(r)).toContain(code);
  expect(r.phase).toBe('06_deploy_prepare');
  expect(state(dir).phases['06_deploy_prepare'].status).toBe(status === 'BLOCKED' ? 'BLOCKED' : 'WAITING_USER');
  expect(fs.existsSync(deliveryDir(loadRun(id)))).toBe(false);
  return r;
}

// ---------------------------------------------------------------- plan

test('a run whose plan has no 06_deploy_prepare (mode package) is BLOCKED PHASE_NOT_IN_PLAN and keeps its state', async () => {
  const { id, dir } = await at({ mode: 'package' });
  expect(state(dir).status).toBe('PACKAGE_VERIFIED');
  const { code, r } = await prep(id);
  expect(code).toBe(3);
  expect(r.status).toBe('BLOCKED');
  expect(reasons(r)).toContain('PHASE_NOT_IN_PLAN');
  expect(state(dir).status).toBe('PACKAGE_VERIFIED');
});

// ---------------------------------------------------------------- 1 target

test('check 1: a run without a deployment target is BLOCKED NO_TARGET', async () => {
  const { id, dir } = await at({ target: null });
  await expectStop(id, dir, 'BLOCKED', 'NO_TARGET');
});

test('check 1: a target not listed in the profile is BLOCKED UNKNOWN_TARGET', async () => {
  const { id, dir } = await at({ target: 'staging' });
  await expectStop(id, dir, 'BLOCKED', 'UNKNOWN_TARGET');
});

// ---------------------------------------------------------------- 2 G4

test('check 2: G4 no longer passed is BLOCKED G4 not passed: <reason>', async () => {
  const { id, dir } = await at();
  saveGate(loadRun(id), 'G4', 'BLOCKED', ['x']);
  await expectStop(id, dir, 'BLOCKED', 'G4 not passed: G4 status BLOCKED');
});

// ---------------------------------------------------------------- 3 target state

test('check 3: an unverified earlier deployment (pending.json) is BLOCKED DEPLOYMENT_UNVERIFIED', async () => {
  const { id, dir } = await at();
  writeJsonAtomic(path.join(deploymentsDir(), 'demo', 'prod', 'pending.json'), { run_id: 'other' });
  await expectStop(id, dir, 'BLOCKED', 'DEPLOYMENT_UNVERIFIED');
});

test('check 3: a target reserved by another run is BLOCKED TARGET_RESERVED', async () => {
  const { id, dir } = await at();
  writeJsonAtomic(path.join(deploymentsDir(), 'demo', 'prod', 'reservation.json'), { run_id: 'other-run', delivery_fingerprint: 'f', at: 'x' });
  await expectStop(id, dir, 'BLOCKED', 'TARGET_RESERVED');
});

test('check 3: a reservation held by this run does not block', async () => {
  const { id } = await at();
  writeJsonAtomic(path.join(deploymentsDir(), 'demo', 'prod', 'reservation.json'), { run_id: id, delivery_fingerprint: 'f', at: 'x' });
  const { r } = await prep(id);
  expect(r.status, JSON.stringify(r)).toBe('PASS');
});

test('check 3: a deployed version other than the run baseline is BLOCKED BASELINE_CHANGED', async () => {
  const { id, dir } = await at();
  writeJsonAtomic(path.join(deploymentsDir(), 'demo', 'prod', 'current.json'), { sha: 'c'.repeat(40) });
  await expectStop(id, dir, 'BLOCKED', 'BASELINE_CHANGED');
});

test('check 3: no recorded deployed version is BLOCKED BASELINE_CHANGED', async () => {
  const { id, dir } = await at({ baseline: false });
  await expectStop(id, dir, 'BLOCKED', 'BASELINE_CHANGED');
});

// ---------------------------------------------------------------- 4 readiness

test('check 4: readiness need (no discovery) is NEED_USER', async () => {
  const { id, dir } = await at();
  fs.rmSync(discoveryDir('demo'), { recursive: true, force: true });
  await expectStop(id, dir, 'NEED_USER', 'READINESS_DISCOVERY');
});

// ---------------------------------------------------------------- 5 runbook

test('check 5: no runbook is NEED_USER RUNBOOK_MISSING', async () => {
  const { id, dir } = await at({ runbook: null });
  await expectStop(id, dir, 'NEED_USER', 'RUNBOOK_MISSING');
});

test('check 5: an unconfirmed runbook is NEED_USER RUNBOOK_NOT_CONFIRMED', async () => {
  const { id, dir } = await at({ confirm: false });
  await expectStop(id, dir, 'NEED_USER', 'RUNBOOK_NOT_CONFIRMED');
});

test('check 5: migrations to run without migration_command is BLOCKED RUNBOOK_NO_MIGRATION_COMMAND', async () => {
  const { id, dir } = await at({ analysis: { migration_order: order([file('a.sql', 'before')]) }, repoFiles: { 'db/a.sql': 'SELECT 1;\n' } });
  await expectStop(id, dir, 'BLOCKED', 'RUNBOOK_NO_MIGRATION_COMMAND');
});

// ---------------------------------------------------------------- 6 rehearsal

test('check 5: a runbook edited after its confirmation (records keep the old hash) is NEED_USER RUNBOOK_NOT_CONFIRMED', async () => {
  const { id, dir } = await at();
  const file = runbookState('demo', 'prod').path;
  fs.writeFileSync(file, JSON.stringify(runbookFor('prod', { backup_items: ['program', 'config'] }), null, 2));
  expect(runbookState('demo', 'prod').confirmed).toBe(false);
  await expectStop(id, dir, 'NEED_USER', 'RUNBOOK_NOT_CONFIRMED');
});

test('check 6: a runbook confirmed again after an edit but not rehearsed again is NEED_USER RUNBOOK_NOT_REHEARSED', async () => {
  const { id, dir } = await at();
  putRunbook('prod', runbookFor('prod', { backup_items: ['program', 'config'] }), { rehearse: false });
  expect(runbookState('demo', 'prod')).toMatchObject({ confirmed: true, rehearsed: false });
  const r = await expectStop(id, dir, 'NEED_USER', 'RUNBOOK_NOT_REHEARSED');
  expect(reasons(r)).toContain('UNREHEARSED_MISSING');
});

test('check 6: a runbook never rehearsed is NEED_USER RUNBOOK_NOT_REHEARSED', async () => {
  const { id, dir } = await at({ rehearse: false });
  await expectStop(id, dir, 'NEED_USER', 'RUNBOOK_NOT_REHEARSED');
});

test('check 6: an empty rehearsal list is NEED_USER RUNBOOK_NOT_REHEARSED', async () => {
  const { id, dir } = await at({ runbook: runbookFor('prod', { rehearsal: [] }), rehearse: false });
  await expectStop(id, dir, 'NEED_USER', 'RUNBOOK_NOT_REHEARSED');
});

test('check 6: a valid unrehearsed approval lets it pass and the documents say not rehearsed', async () => {
  const { id, dir } = await at({ rehearse: false });
  const sha = runbookState('demo', 'prod').sha256;
  writeJsonAtomic(path.join(dir, 'approvals', 'unrehearsed-prod.json'), { run_id: id, target_id: 'prod', runbook_sha256: sha, approved_by: 'Alice' });
  const { r } = await prep(id);
  expect(r.status, JSON.stringify(r)).toBe('PASS');
  expect(r.rehearsed).toBe(false);
  expect(fs.readFileSync(path.join(r.delivery as string, '03_deploy-and-rollback.md'), 'utf8')).toContain('not rehearsed');
});

test('check 6: an unrehearsed approval for another runbook hash does not count', async () => {
  const { id, dir } = await at({ rehearse: false });
  writeJsonAtomic(path.join(dir, 'approvals', 'unrehearsed-prod.json'), { run_id: id, target_id: 'prod', runbook_sha256: 'f'.repeat(64), approved_by: 'Alice' });
  await expectStop(id, dir, 'NEED_USER', 'RUNBOOK_NOT_REHEARSED');
});

// ---------------------------------------------------------------- 7 PR fields

test('check 7: PR field issues in the analysis are BLOCKED PR_FIELDS_INVALID', async () => {
  const { id, dir } = await at();
  writeAnalysis(dir, { pr_field_issues: ['PR101: migration field says none'] });
  await expectStop(id, dir, 'BLOCKED', 'PR_FIELDS_INVALID');
});

// ---------------------------------------------------------------- 8 SQL approvals

const withCommand = { runbook: runbookFor('prod', { migration_command: 'run-sql {{file}}' }) };

test('check 8: after-switch SQL without sql-timing approval is NEED_USER SQL_AFTER_SWITCH_NOT_APPROVED', async () => {
  const { id, dir } = await at({ ...withCommand, analysis: { migration_order: order([file('late.sql', 'after')]) }, repoFiles: { 'db/late.sql': 'SELECT 2;\n' } });
  const r = await expectStop(id, dir, 'NEED_USER', 'SQL_AFTER_SWITCH_NOT_APPROVED');
  expect(reasons(r)).toContain('SQL_TIMING_MISSING');
});

test('check 8: an ambiguous migration order without sql-order approval is NEED_USER MIGRATION_ORDER_AMBIGUOUS', async () => {
  const { id, dir } = await at({ analysis: { migration_order: order([], { collisions: ['01: a.sql, b.sql'] }) } });
  await expectStop(id, dir, 'NEED_USER', 'MIGRATION_ORDER_AMBIGUOUS');
});

test('check 8: an order by file name without sql-order approval is NEED_USER MIGRATION_ORDER_BY_NAME', async () => {
  const { id, dir } = await at({ analysis: { migration_order: order([], { by_name: ['a.sql'] }) } });
  await expectStop(id, dir, 'NEED_USER', 'MIGRATION_ORDER_BY_NAME');
});

test('check 8: valid sql-timing and sql-order approvals let a run with after-switch SQL pass', async () => {
  const { id, dir } = await at({
    ...withCommand,
    analysis: { migration_order: order([file('late.sql', 'after')], { by_name: ['late.sql'] }) },
    repoFiles: { 'db/late.sql': 'SELECT 2;\n' },
  });
  const sha = migrationOrderSha(loadRun(id));
  for (const action of ['sql-timing', 'sql-order']) {
    writeJsonAtomic(path.join(dir, 'approvals', `${action}-any.json`), { run_id: id, action, migration_order_sha256: sha, approved_by: 'Alice' });
  }
  const { r } = await prep(id);
  expect(r.status, JSON.stringify(r)).toBe('PASS');
  expect(r.migration_files).toBe(1);
  expect(r.scripts).toContain('50_migrations-after.sh');
  expect(fs.readFileSync(path.join(r.delivery as string, 'migrations', 'after', 'late.sql'), 'utf8')).toBe('SELECT 2;\n');
});

test('check 8: a sql-order approval for another migration order does not count', async () => {
  const { id, dir } = await at({ analysis: { migration_order: order([], { by_name: ['a.sql'] }) } });
  writeJsonAtomic(path.join(dir, 'approvals', 'sql-order-any.json'), { run_id: id, action: 'sql-order', migration_order_sha256: 'f'.repeat(64) });
  const r = await expectStop(id, dir, 'NEED_USER', 'MIGRATION_ORDER_BY_NAME');
  expect(reasons(r)).toContain('SQL_ORDER_STALE');
});

// ---------------------------------------------------------------- 9 analysis

test('check 9: an analysis changed after its confirmation is NEED_USER ANALYSIS_NOT_CONFIRMED', async () => {
  const { id, dir } = await at();
  writeAnalysis(dir, { note: 'edited' });
  await expectStop(id, dir, 'NEED_USER', 'ANALYSIS_NOT_CONFIRMED');
});

// ---------------------------------------------------------------- 10 PASS and G5

test('full PASS writes the delivery, G5 and READY_FOR_DEPLOYMENT', async () => {
  const { id, dir } = await at();
  const { code, r } = await prep(id);
  expect(code).toBe(0);
  expect(r).toMatchObject({ command: 'deploy-prep', status: 'PASS', state: 'READY_FOR_DEPLOYMENT', rehearsed: true, migration_files: 0, rollback_files: 0 });
  const run = loadRun(id);
  expect(r.delivery).toBe(deliveryDir(run));
  expect(r.delivery_fingerprint).toBe(deliveryFingerprint(deliveryDir(run))?.fingerprint);
  expect(r.scripts).toEqual(['00_verify-package.sh', '10_backup.sh', '40_deploy.sh', '60_verify.sh', '90_rollback.sh']);
  expect((r.needs as string[]).length).toBe(4);
  expect((r.needs as string[]).join('\n')).toContain('final-gate');
  expect(state(dir).status).toBe('READY_FOR_DEPLOYMENT');
  expect(state(dir).phases['06_deploy_prepare'].status).toBe('PASS');
  expect(gateValid(run, 'G5')).toEqual({ valid: true, reason: '' });
  const g5 = JSON.parse(fs.readFileSync(path.join(dir, 'evidence', 'gates', 'G5.json'), 'utf8'));
  expect(g5.detail).toMatchObject({ delivery: deliveryDir(run), delivery_fingerprint: r.delivery_fingerprint });
  expect(g5.detail.package_fingerprint).toMatch(/^[0-9a-f]{64}$/);
  // the delivery documents are published next to the other run documents
  const docs = path.join(projectDir('demo'), 'docs');
  const published = fs.readdirSync(docs).flatMap((d) => fs.readdirSync(path.join(docs, d)));
  for (const name of ['03_deploy-and-rollback.md', '04_production-checklist.md', '05_recovery-plan.md']) expect(published).toContain(name);
});

test('03 lists changed key names and tells the engineer to check an unparsed config file by hand', async () => {
  const configs = [
    { path: 'Web.config', parse_failed: false, added: ['NewKey'], removed: [], changed: ['Timeout'] },
    { path: 'app.config', parse_failed: true, manual_review: true },
  ];
  const { id } = await at({ analysis: { configs } });
  const { r } = await prep(id);
  expect(r.status, JSON.stringify(r)).toBe('PASS');
  const md = fs.readFileSync(path.join(r.delivery as string, '03_deploy-and-rollback.md'), 'utf8');
  const web = md.split('\n').find((l) => l.includes('Web.config')) ?? '';
  expect(web).toContain('NewKey');
  expect(web).toContain('Timeout');
  const app = md.split('\n').find((l) => l.includes('app.config')) ?? '';
  expect(app).toBe(`- ${t('deploy.docConfigManual', { path: 'app.config' })}`);
});

test('a copy error while publishing the documents is logged and the run stays READY_FOR_DEPLOYMENT', async () => {
  const { id, dir } = await at();
  fs.mkdirSync(path.join(dir, 'delivery', '03_deploy-and-rollback.md'), { recursive: true });
  const { code, r } = await prep(id);
  expect(code).toBe(0);
  expect(r.status, JSON.stringify(r)).toBe('PASS');
  expect(state(dir).status).toBe('READY_FOR_DEPLOYMENT');
  const events = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8');
  expect(events).toMatch(/"project-doc".*03_deploy-and-rollback\.md.*skipped/);
});

test('editing 03 after PASS makes G5 not valid with the delivery-changed reason', async () => {
  const { id } = await at();
  const { r } = await prep(id);
  fs.appendFileSync(path.join(r.delivery as string, '03_deploy-and-rollback.md'), 'extra\n');
  const g = gateValid(loadRun(id), 'G5');
  expect(g.valid).toBe(false);
  expect(g.reason).toContain('DELIVERY_CHANGED');
});

test('a run on site writing logs/ does not change G5', async () => {
  const { id } = await at();
  const { r } = await prep(id);
  fs.mkdirSync(path.join(r.delivery as string, 'logs'), { recursive: true });
  fs.writeFileSync(path.join(r.delivery as string, 'logs', 'x.log'), 'PASS\n');
  expect(gateValid(loadRun(id), 'G5').valid).toBe(true);
});

test('deleting the delivery folder makes G5 not valid without an exception', async () => {
  const { id } = await at();
  const { r } = await prep(id);
  fs.rmSync(r.delivery as string, { recursive: true, force: true });
  const g = gateValid(loadRun(id), 'G5');
  expect(g.valid).toBe(false);
  expect(g.reason).toContain('DELIVERY_CHANGED');
});

test('a second deploy-prep writes a new fingerprint, supersedes the old folder and marks FINAL STALE', async () => {
  const { id, dir } = await at();
  const first = (await prep(id)).r;
  saveGate(loadRun(id), 'FINAL', 'PASS', [], { target_id: 'prod', delivery_fingerprint: first.delivery_fingerprint });
  expect(gateValid(loadRun(id), 'FINAL').valid).toBe(true);
  // The fingerprint covers content only (generated_at sits in the excluded manifest), so change an input: a reconfirmed runbook.
  putRunbook('prod', runbookFor('prod', { backup_items: ['program', 'config'] }));
  const second = (await prep(id)).r;
  expect(second.status, JSON.stringify(second)).toBe('PASS');
  expect(second.delivery_fingerprint).not.toBe(first.delivery_fingerprint);
  const parent = path.dirname(second.delivery as string);
  const base = path.basename(second.delivery as string);
  expect(fs.readdirSync(parent).filter((n) => n.startsWith(`${base}.superseded-`))).toHaveLength(1);
  const final = JSON.parse(fs.readFileSync(path.join(dir, 'evidence', 'gates', 'FINAL.json'), 'utf8'));
  expect(final.status).toBe('STALE');
  expect(gateValid(loadRun(id), 'FINAL').valid).toBe(false);
  expect(gateValid(loadRun(id), 'G5').valid).toBe(true);
});

test('FINAL is not valid while G5 is not valid', async () => {
  const { id } = await at();
  const { r } = await prep(id);
  saveGate(loadRun(id), 'FINAL', 'PASS', [], { target_id: 'prod', delivery_fingerprint: r.delivery_fingerprint });
  expect(gateValid(loadRun(id), 'FINAL').valid).toBe(true);
  saveGate(loadRun(id), 'G5', 'BLOCKED', ['x']);
  const g = gateValid(loadRun(id), 'FINAL');
  expect(g.valid).toBe(false);
  expect(g.reason).toContain('G5');
});

test('a writeDelivery failure is BLOCKED with its reason code and leaves no delivery', async () => {
  const { id, dir } = await at({ ...withCommand, analysis: { migration_order: order([file('bad name.sql', 'before')]) }, repoFiles: { 'db/bad name.sql': 'SELECT 1;\n' } });
  await expectStop(id, dir, 'BLOCKED', 'MIGRATION_NAME_UNSAFE');
  expect(fs.existsSync(path.join(dir, 'evidence', 'gates', 'G5.json'))).toBe(false);
});

test('check 5: a confirmed migration_command without {{file}} is BLOCKED RUNBOOK_MIGRATION_NO_FILE when migrations exist', async () => {
  const { id, dir } = await at({
    runbook: runbookFor('prod', { migration_command: 'run-sql all.sql' }),
    analysis: { migration_order: order([file('a.sql', 'before')]) },
    repoFiles: { 'db/a.sql': 'SELECT 1;\n' },
  });
  await expectStop(id, dir, 'BLOCKED', 'RUNBOOK_MIGRATION_NO_FILE');
});

test('check 5: a migration_command without {{file}} does not matter when no migration runs', async () => {
  const { id } = await at({ runbook: runbookFor('prod', { migration_command: 'run-sql all.sql' }) });
  expect((await prep(id)).r.status).toBe('PASS');
});

// ---------------------------------------------------------------- rule pack checklist items

const checklistItems = (delivery: string): { id: string; phase: string; how: string }[] =>
  JSON.parse(fs.readFileSync(path.join(delivery, 'scripts', 'verify-checklist.template.json'), 'utf8')).items;
const issue = (p: string, rules: string[], source = 'sql') => ({ path: p, pack: 'sqlserver-2014', source, rules });

test('rule pack: one immediate checklist item per flagged file and the run still passes', async () => {
  const { id } = await at({ analysis: { rule_pack_issues: [issue('db/001.sql', ['STRING_AGG', 'TRIM']), issue('src/Repo.cs', ['TRIM'], 'embedded')] } });
  const { r } = await prep(id);
  expect(r.status, JSON.stringify(r)).toBe('PASS');
  const items = checklistItems(r.delivery as string);
  expect(items.slice(-2).map((i) => [i.id, i.phase])).toEqual([
    ['sql2014-1', 'immediate'],
    ['sql2014-2', 'immediate'],
  ]);
  expect(items.at(-2)!.how).toContain('db/001.sql');
  expect(items.at(-2)!.how).toContain('STRING_AGG, TRIM');
  expect(items.at(-1)!.how).toContain('src/Repo.cs');
});

test('rule pack: an analysis without rule_pack_issues gives the same checklist ids as before', async () => {
  const { id } = await at();
  const { r } = await prep(id);
  expect(checklistItems(r.delivery as string).map((i) => i.id)).toEqual(['PR101-smoke', 'PR102-smoke', 'version-identity', 'site-available']);
});

test('rule pack: a file that was not scanned gets an item that asks for a check by hand', async () => {
  const { id } = await at({ analysis: { rule_pack_issues: [{ path: 'big.sql', pack: 'sqlserver-2014', source: 'sql', rules: [], skipped: 'too-large' }] } });
  const { r } = await prep(id);
  expect(r.status, JSON.stringify(r)).toBe('PASS');
  const last = checklistItems(r.delivery as string).at(-1)!;
  expect(last.id).toBe('sql2014-1');
  expect(last.how).toBe(t('deploy.checkRulePackSkipped', { path: 'big.sql' }, 'en'));
});

test('rule pack: entries without a path or a rules list are ignored', async () => {
  const { id } = await at({ analysis: { rule_pack_issues: [{ path: 'x.sql' }, 'junk'] } });
  const { r } = await prep(id);
  expect(r.status, JSON.stringify(r)).toBe('PASS');
  expect(checklistItems(r.delivery as string).some((i) => i.id.startsWith('sql2014-'))).toBe(false);
});

test('rule pack: a repo checklist item that already uses sql2014-1 is BLOCKED DELIVERY_DOC_INPUT naming the id', async () => {
  const config = {
    commands: { test: 'node gen.js', test_report: 'reports/junit.xml', package: 'node pack.js {{out}}', start_site: null, stage_start: 'node server.js {{port}}' },
    package: { required: ['package.json'], forbidden_paths: [], tree_match: [] },
    delivery: { checklist: [{ id: 'sql2014-1', phase: 'immediate', how: 'x' }] },
  };
  const { id } = await at({
    analysis: { rule_pack_issues: [issue('db/001.sql', ['STRING_AGG'])] },
    repoFiles: { 'shipyard.config.json': JSON.stringify(config) },
  });
  const { r } = await prep(id);
  expect(r.status, JSON.stringify(r)).toBe('BLOCKED');
  expect(reasons(r)).toContain('DELIVERY_DOC_INPUT');
  expect(reasons(r)).toContain('sql2014-1');
  expect(reasons(r)).toContain('sql2014-<n>');
});
