import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { MigrationOrder, MigrationOrderFile } from '../analyze/pr-fields.js';
import { gitBlob } from '../core/git.js';
import { sha256Text, treeFingerprint } from '../core/hash.js';
import { findSecrets } from '../core/redact.js';
import { fail } from '../core/result.js';
import type { Run } from '../core/run.js';
import { deliveriesDir } from '../core/store.js';
import { t } from '../i18n/index.js';
import { packageTreeDir, readManifest } from '../package/verify.js';
import {
  renderDeployAndRollback,
  renderProductionChecklist,
  renderRecoveryPlan,
  verifyChecklistTemplate,
  type ChecklistExtra,
  type DeliveryDocInput,
} from './docs.js';
import type { Runbook, TargetOs } from './runbook.js';
import { renderMigrationBatch, renderSection, renderVerifyPackage, scriptExt, toFileText, type MigrationGroup, type Section } from './scripts.js';

export const DELIVERY_MANIFEST = 'delivery-manifest.json';
export const DELIVERY_ALGORITHM = 'sha256 over sorted "path<TAB>sha256" lines';
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,150}$/;
const GROUPS: MigrationGroup[] = ['day-before', 'before', 'after', 'rollback'];
const BATCH_NUMBER: Record<MigrationGroup, string> = { 'day-before': '20', before: '30', after: '50', rollback: '91' };

export interface WriteDeliveryContext {
  runbook: Runbook;
  rehearsed: boolean;
  os: TargetOs;
  order: MigrationOrder;
  docs: DeliveryDocInput;
  checklistExtra: ChecklistExtra[];
}

export interface WriteDeliveryResult {
  dir: string;
  fingerprint: string;
  scripts: string[];
  migrationFiles: number;
  rollbackFiles: number;
  superseded: string | null;
}

export const deliveryDir = (run: Run): string => path.join(deliveriesDir(), `shipyard-oss_${run.task.project_id}_${run.task.run_id}`);

const ordinal = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Plan Decision 8: sha256 over the sorted `path<TAB>sha256` lines of every file except `delivery-manifest.json`
 * and everything under `logs/`, so running the scripts on site never changes it. Null when `dir` is missing.
 */
export function deliveryFingerprint(dir: string): { files: { path: string; sha256: string }[]; fingerprint: string } | null {
  try {
    if (!fs.statSync(dir).isDirectory()) return null;
    const files = treeFingerprint(dir, [DELIVERY_MANIFEST])
      .files.filter((f) => !f.path.startsWith('logs/'))
      .map((f) => ({ path: f.path, sha256: f.sha256 }))
      .sort((a, b) => ordinal(a.path, b.path));
    return { files, fingerprint: sha256Text(files.map((f) => `${f.path}\t${f.sha256}`).join('\n')) };
  } catch {
    return null;
  }
}

const utc = (d: Date): string => d.toISOString().replace(/[-:T]/g, '').slice(0, 14);

function put(root: string, rel: string, data: Buffer | string): void {
  const p = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
}

const groupOf = (g: string): MigrationGroup => {
  if (g === 'daybefore') return 'day-before';
  if (g === 'before' || g === 'check') return 'before';
  if (g === 'after' || g === 'rollback') return g;
  return fail('DELIVERY_DOC_INPUT', t('deploy.deliveryUnknownGroup', { group: g }));
};

/**
 * Assembles the folder the on-site engineer deploys from. Everything is written into `<dir>.tmp-<pid>`;
 * only when that is complete is the old folder renamed aside and the new one renamed into place.
 */
export function writeDelivery(run: Run, ctx: WriteDeliveryContext): WriteDeliveryResult {
  const dir = deliveryDir(run);
  const tmp = `${dir}.tmp-${process.pid}`;
  fs.rmSync(tmp, { recursive: true, force: true });
  try {
    const built = build(run, ctx, tmp);
    return { ...built, ...swap(dir, tmp) };
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}

function swap(dir: string, tmp: string): { dir: string; superseded: string | null } {
  let superseded: string | null = null;
  if (fs.existsSync(dir)) {
    let when = new Date();
    superseded = `${dir}.superseded-${utc(when)}`;
    while (fs.existsSync(superseded)) {
      when = new Date(when.getTime() + 1000);
      superseded = `${dir}.superseded-${utc(when)}`;
    }
    fs.renameSync(dir, superseded);
  }
  try {
    fs.renameSync(tmp, dir);
  } catch (e) {
    if (superseded !== null) fs.renameSync(superseded, dir);
    throw e;
  }
  return { dir, superseded };
}

function build(run: Run, ctx: WriteDeliveryContext, tmp: string): Omit<WriteDeliveryResult, 'superseded'> {
  const { os, order } = ctx;
  const ext = scriptExt(os);
  const locale = ctx.docs.locale;
  const manifest = readManifest(run);
  const tree = packageTreeDir(run);
  if (manifest === null || !fs.existsSync(tree)) fail('DELIVERY_PACKAGE_MISMATCH', t('deploy.deliveryNoPackage'));
  const sha = run.task.target_sha ?? '';
  if (sha === '') fail('DELIVERY_NO_TARGET_SHA', t('deploy.deliveryNoTargetSha'));
  if (manifest.target_sha !== sha) fail('DELIVERY_NO_TARGET_SHA', t('deploy.deliveryShaMismatch', { manifest: manifest.target_sha, run: sha }));
  const generated: string[] = [];
  const text = (rel: string, data: Buffer | string): void => {
    put(tmp, rel, data);
    generated.push(rel);
  };

  // package/ is a copy of the verified tree; it must still be the tree G4 verified.
  fs.mkdirSync(tmp, { recursive: true });
  fs.cpSync(tree, path.join(tmp, 'package'), { recursive: true });
  const copied = treeFingerprint(path.join(tmp, 'package'), []).fingerprint;
  if (copied !== manifest.fingerprint) fail('DELIVERY_PACKAGE_MISMATCH', t('deploy.deliveryPackageMismatch', { expected: manifest.fingerprint, actual: copied }));
  put(tmp, 'manifest.json', fs.readFileSync(path.join(run.dir, 'artifacts', 'package-manifest.json')));

  for (const name of ['01_change-summary.md', '02_smoke-steps.md']) {
    const src = path.join(run.dir, 'delivery', name);
    if (fs.existsSync(src)) put(tmp, name, fs.readFileSync(src));
  }

  // Migrations: exported from git at the target commit, byte for byte. sha256 is of those bytes.
  const source = path.join(run.dir, 'source');
  const batches: Record<MigrationGroup, { name: string; sha256: string }[]> = { 'day-before': [], before: [], after: [], rollback: [] };
  const place = (f: MigrationOrderFile, group: MigrationGroup): void => {
    if (!SAFE_NAME.test(f.name)) fail('MIGRATION_NAME_UNSAFE', t('deploy.migrationNameUnsafe', { name: f.name }));
    const bytes = gitBlob(source, sha, f.path);
    put(tmp, `migrations/${group}/${f.name}`, bytes);
    batches[group].push({ name: f.name, sha256: sha256Bytes(bytes) });
  };
  for (const f of order.files) place(f, groupOf(f.group));
  for (const f of order.rollback) place(f, 'rollback');
  const present = GROUPS.filter((g) => batches[g].length > 0);
  if (present.length > 0 && ctx.runbook.migration_command === null) fail('DELIVERY_DOC_INPUT', t('deploy.deliveryNoMigrationCommand'));

  // Scripts.
  const batchFile = (g: MigrationGroup): string | null => (batches[g].length > 0 ? `${BATCH_NUMBER[g]}_migrations-${g}${ext}` : null);
  const vars = {
    sha,
    package_path: 'package',
    migrations: { 'day-before': batchFile('day-before'), before: batchFile('before'), after: batchFile('after'), rollback: batchFile('rollback') },
  };
  const sections: [string, Section][] = [
    ['10_backup', 'backup'],
    ['40_deploy', 'deploy'],
    ['60_verify', 'verify'],
    ['90_rollback', 'rollback'],
  ];
  const scriptList: { section: string; file: string }[] = [{ section: 'verify-package', file: `00_verify-package${ext}` }];
  for (const [base, section] of sections) {
    const file = `${base}${ext}`;
    text(`scripts/${file}`, toFileText(os, renderSection(os, section, ctx.runbook.sections[section], vars, locale)));
    scriptList.push({ section, file });
  }
  for (const g of present) {
    text(`scripts/${batchFile(g)}`, toFileText(os, renderMigrationBatch(os, g, batches[g], ctx.runbook.migration_command ?? '', locale)));
  }

  // Documents 03-05 and the verify checklist.
  const docs: DeliveryDocInput = {
    ...ctx.docs,
    runbook: ctx.runbook,
    rehearsed: ctx.rehearsed,
    packageFingerprint: manifest.fingerprint,
    scripts: scriptList,
    migrationBatches: present.map((g) => ({ group: g, file: batchFile(g)!, count: batches[g].length })),
    rollbackCount: batches.rollback.length,
  };
  text('03_deploy-and-rollback.md', renderDeployAndRollback(docs));
  text('04_production-checklist.md', renderProductionChecklist(docs));
  text('05_recovery-plan.md', renderRecoveryPlan(docs));
  text('scripts/verify-checklist.template.json', JSON.stringify(verifyChecklistTemplate(docs, ctx.checklistExtra), null, 2) + '\n');
  generated.push('manifest.json');
  for (const name of ['01_change-summary.md', '02_smoke-steps.md']) if (fs.existsSync(path.join(tmp, name))) generated.push(name);

  // Second layer behind runbook-confirm: nothing we generated may look like a secret.
  for (const rel of generated) {
    const ids = findSecrets(fs.readFileSync(path.join(tmp, ...rel.split('/'))).toString('utf8'));
    if (ids.length > 0) fail('DELIVERY_SECRET_FOUND', t('deploy.deliverySecretFound', { file: rel, ids: ids.join(', ') }));
  }

  // 00_verify-package covers every file except itself, delivery-manifest.json and logs/.
  const listed = deliveryFingerprint(tmp) ?? fail('DELIVERY_DOC_INPUT', t('deploy.deliveryFingerprintFailed'));
  const verifyFile = `scripts/00_verify-package${ext}`;
  put(tmp, verifyFile, toFileText(os, renderVerifyPackage(os, listed.files, locale)));
  const fp = deliveryFingerprint(tmp) ?? fail('DELIVERY_DOC_INPUT', t('deploy.deliveryFingerprintFailed'));
  put(
    tmp,
    DELIVERY_MANIFEST,
    JSON.stringify(
      {
        run_id: run.task.run_id,
        target_id: ctx.docs.targetId,
        algorithm: DELIVERY_ALGORITHM,
        excluded: [DELIVERY_MANIFEST],
        files: fp.files,
        fingerprint: fp.fingerprint,
        generated_at: new Date().toISOString(),
      },
      null,
      2,
    ) + '\n',
  );
  return {
    dir: tmp,
    fingerprint: fp.fingerprint,
    scripts: scriptList.map((s) => s.file).concat(present.map((g) => batchFile(g)!)).sort(),
    migrationFiles: order.files.length,
    rollbackFiles: order.rollback.length,
  };
}

function sha256Bytes(b: Buffer): string {
  return createHash('sha256').update(b).digest('hex');
}
