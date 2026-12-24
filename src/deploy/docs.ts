import { fail } from '../core/result.js';
import { t, type Locale } from '../i18n/index.js';
import { cell as renderCell, writesData, type AcceptanceRow } from '../run/render.js';
import type { Runbook } from './runbook.js';

export interface DeliveryDocInput {
  locale: Locale;
  project: string;
  runId: string;
  targetId: string;
  targetLabel: string;
  baselineShort: string;
  targetShort: string;
  prs: string[];
  acceptance: Record<string, AcceptanceRow[]>;
  runbook: Runbook;
  rehearsed: boolean;
  /** Script file names by section (verify-package, backup, deploy, verify, rollback); never hardcoded here. */
  scripts: { section: string; file: string }[];
  /** Migration batches that exist, by group (day-before, before, after, rollback). */
  migrationBatches: { group: string; file: string; count: number }[];
  rollbackCount: number;
  /** Key names only; a value never reaches a delivery file. */
  /** `manual`: the file could not be parsed, so its key lists are unknown and the engineer checks it by hand. */
  configKeys: { path: string; added: string[]; removed: string[]; changed?: string[]; manual?: boolean }[];
  packageFingerprint: string;
}

export interface ChecklistExtra {
  id: string;
  phase: 'immediate' | 'follow-up';
  how: string;
}

/** The `cell()` of src/run/render.ts (no pipes, no line breaks), safe for missing values. */
const cell = (s: string): string => renderCell(String(s ?? ''));
/** A sentence fragment without its closing period, so the catalog template adds its own. */
const bare = (s: string): string => cell(s).replace(/[.。]+$/, '');
const notRehearsed = (i: DeliveryDocInput): string[] => (i.rehearsed ? [] : [`**${t('deploy.docNotRehearsed', undefined, i.locale)}**`, '']);

const scriptFile = (i: DeliveryDocInput, section: string): string | undefined => i.scripts.find((s) => s.section === section)?.file;
const batch = (i: DeliveryDocInput, group: string): { group: string; file: string; count: number } | undefined =>
  i.migrationBatches.find((b) => b.group === group && b.count > 0);

const groupLabel = (group: string, L: Locale): string => {
  const key = (
    {
      'day-before': 'deploy.docGroupDayBefore',
      before: 'deploy.docGroupBefore',
      after: 'deploy.docGroupAfter',
      rollback: 'deploy.docGroupRollback',
    } as const
  )[group as 'day-before' | 'before' | 'after' | 'rollback'];
  return key === undefined ? cell(group) : t(key, undefined, L);
};

const sectionLabel = (section: 'backup' | 'deploy' | 'verify' | 'rollback', L: Locale): string =>
  t(
    (
      {
        backup: 'deploy.docSectionBackup',
        deploy: 'deploy.docSectionDeploy',
        verify: 'deploy.docSectionVerify',
        rollback: 'deploy.docSectionRollback',
      } as const
    )[section],
    undefined,
    L,
  );

const meta = (i: DeliveryDocInput): string[] => [
  t('deploy.docMeta', { target: cell(i.targetId), label: cell(i.targetLabel), baseline: i.baselineShort, version: i.targetShort, fingerprint: i.packageFingerprint }, i.locale),
  '',
  t('deploy.docIncluded', { prs: i.prs.map(cell).join(', ') }, i.locale),
  '',
];

const runbookSteps = (i: DeliveryDocInput, section: 'backup' | 'deploy' | 'verify' | 'rollback'): string[] => {
  const steps = i.runbook.sections[section];
  if (steps.length === 0) return [];
  return [
    `### ${sectionLabel(section, i.locale)}`,
    '',
    ...steps.map((s, n) => t('deploy.docRunbookStep', { n: n + 1, action: bare(s.action), expected: bare(s.expected), stop: bare(s.stop_if) }, i.locale)),
    '',
  ];
};

/** 03_deploy-and-rollback.md: the numbered script list, then the step details. */
export function renderDeployAndRollback(i: DeliveryDocInput): string {
  const L = i.locale;
  const steps: string[] = [];
  const add = (text: string): void => {
    steps.push(`${steps.length + 1}. ${text}`);
  };
  const verifyPkg = scriptFile(i, 'verify-package');
  if (verifyPkg) add(t('deploy.docStepVerifyPackage', { file: verifyPkg }, L));
  const backup = scriptFile(i, 'backup');
  if (backup) add(t('deploy.docStepBackup', { file: backup }, L));
  const addBatch = (group: string): void => {
    const b = batch(i, group);
    if (b) add(t('deploy.docStepBatch', { file: b.file, count: b.count, group: groupLabel(group, L) }, L));
  };
  addBatch('day-before');
  addBatch('before');
  const deploy = scriptFile(i, 'deploy');
  if (deploy) add(t('deploy.docStepDeploy', { file: deploy }, L));
  addBatch('after');
  const verify = scriptFile(i, 'verify');
  if (verify) add(t('deploy.docStepVerify', { file: verify }, L));

  const keys = (names: string[] | undefined): string => ((names ?? []).length > 0 ? (names ?? []).map(cell).join(', ') : t('deploy.docConfigNone', undefined, L));
  const configLines = i.configKeys.map((c) =>
    c.manual === true
      ? `- ${t('deploy.docConfigManual', { path: cell(c.path) }, L)}`
      : `- ${t('deploy.docConfigLine', { path: cell(c.path), added: keys(c.added), removed: keys(c.removed), changed: keys(c.changed) }, L)}`,
  );
  const backupItems = i.runbook.backup_items.length > 0 ? [t('deploy.docBackupItems', { items: i.runbook.backup_items.map(cell).join(', ') }, L), ''] : [];
  return (
    [
      t('deploy.docDeployTitle', { project: cell(i.project) }, L),
      '',
      ...notRehearsed(i),
      t('deploy.docApprovalExpiry', undefined, L),
      '',
      t('deploy.docLogsNotice', undefined, L),
      '',
      ...meta(i),
      t('deploy.docStopRule', undefined, L),
      '',
      t('deploy.docHeadSteps', undefined, L),
      '',
      ...steps,
      '',
      ...(configLines.length > 0 ? [t('deploy.docHeadConfig', undefined, L), '', ...configLines, ''] : []),
      t('deploy.docHeadStepDetail', undefined, L),
      '',
      ...backupItems,
      ...runbookSteps(i, 'backup'),
      ...runbookSteps(i, 'deploy'),
      ...runbookSteps(i, 'verify'),
    ]
      .join('\n')
      .trimEnd() + '\n'
  );
}

/** One checklist line per acceptance row; a row that writes data is open-only; no rows gives one generic line. */
function prChecks(i: DeliveryDocInput, pr: string): { how: string }[] {
  const L = i.locale;
  const rows = i.acceptance[pr] ?? [];
  if (rows.length === 0) return [{ how: t('deploy.docGenericRow', { pr: cell(pr) }, L) }];
  return rows.map((r) =>
    writesData(r)
      ? { how: t('deploy.docOpenOnly', { role: cell(r.role), page: cell(r.page) }, L) }
      : { how: t('deploy.docRowStep', { role: cell(r.role), page: cell(r.page), action: cell(r.action), expected: cell(r.expected) }, L) },
  );
}

/** 04_production-checklist.md. */
export function renderProductionChecklist(i: DeliveryDocInput): string {
  const L = i.locale;
  const out = [
    t('deploy.docChecklistTitle', { project: cell(i.project) }, L),
    '',
    ...notRehearsed(i),
    ...meta(i),
    t('deploy.docHeadGeneral', undefined, L),
    '',
    `1. ${t('deploy.docGeneralVersion', { version: i.targetShort }, L)}`,
    `2. ${t('deploy.docGeneralSite', undefined, L)}`,
    '',
  ];
  for (const pr of i.prs) {
    out.push(t('deploy.docHeadPr', { pr: cell(pr) }, L), '');
    prChecks(i, pr).forEach((c, n) => out.push(`${n + 1}. ${c.how}`));
    out.push('');
  }
  return out.join('\n').trimEnd() + '\n';
}

/** 05_recovery-plan.md. */
export function renderRecoveryPlan(i: DeliveryDocInput): string {
  const L = i.locale;
  const steps: string[] = [];
  const add = (text: string): void => {
    steps.push(`${steps.length + 1}. ${text}`);
  };
  const rollback = scriptFile(i, 'rollback');
  if (rollback) add(t('deploy.docStepRollback', { file: rollback }, L));
  const hasBatch = i.rollbackCount > 0;
  const rb = i.migrationBatches.find((b) => b.group === 'rollback');
  if (hasBatch && rb === undefined) fail('DELIVERY_DOC_INPUT', t('deploy.docInputRollback', { count: i.rollbackCount }));
  if (hasBatch && rb) add(t('deploy.docStepRollbackBatch', { file: rb.file, count: i.rollbackCount }, L));
  add(t('deploy.docAfterRollback', { baseline: i.baselineShort }, L));
  return (
    [
      t('deploy.docRollbackTitle', { project: cell(i.project) }, L),
      '',
      ...notRehearsed(i),
      ...meta(i),
      t('deploy.docHeadWhen', undefined, L),
      '',
      t('deploy.docWhenText', undefined, L),
      '',
      t('deploy.docHeadRollbackSteps', undefined, L),
      '',
      ...(hasBatch ? [`**${t('deploy.docDataLoss', undefined, L)}**`, ''] : [t('deploy.docNoRollbackBatch', undefined, L), '']),
      ...steps,
      '',
      ...runbookSteps(i, 'rollback'),
    ]
      .join('\n')
      .trimEnd() + '\n'
  );
}

export interface RecoveryRunPlanInput {
  locale: Locale;
  project: string;
  runId: string;
  targetId: string;
  /** Last verified version from current.json; null when none is recorded. */
  previousSha: string | null;
  failedSha: string;
  deployResult: string;
  /** The backup record of the run; null when there is none. */
  backup: { backup_ref: string; restorable: string; items: string[] } | null;
  hasDbChange: boolean;
  /** File name of the target's rollback script, as the delivery wrote it (90_rollback.ps1 or 90_rollback.sh). */
  rollbackScript: string;
}

/** `<run>/recovery/recovery-plan.md`: for the on-site engineer; one action per numbered step, plain words. */
export function renderRecoveryRunPlan(i: RecoveryRunPlanInput): string {
  const L = i.locale;
  const steps = ['deploy.recStep1', 'deploy.recStep2', 'deploy.recStep3', 'deploy.recStep4', 'deploy.recStep5', 'deploy.recStep6'] as const;
  return (
    [
      t('deploy.recTitle', { project: cell(i.project) }, L),
      '',
      t('deploy.recMeta', { target: cell(i.targetId), runId: cell(i.runId) }, L),
      '',
      t('deploy.recHeadFacts', undefined, L),
      '',
      `- ${i.previousSha ? t('deploy.recPrev', { sha: cell(i.previousSha) }, L) : t('deploy.recPrevNone', undefined, L)}`,
      `- ${t('deploy.recFailed', { sha: cell(i.failedSha) }, L)}`,
      `- ${t('deploy.recResult', { result: cell(i.deployResult) }, L)}`,
      `- ${
        i.backup
          ? t('deploy.recBackup', { ref: cell(i.backup.backup_ref), items: i.backup.items.map(cell).join(', '), restorable: cell(i.backup.restorable) }, L)
          : t('deploy.recBackupNone', undefined, L)
      }`,
      `- ${i.hasDbChange ? t('deploy.recDb', undefined, L) : t('deploy.recNoDb', undefined, L)}`,
      '',
      t('deploy.recHeadSteps', undefined, L),
      '',
      ...steps.map((k, n) => `${n + 1}. ${t(k, { script: cell(i.rollbackScript) }, L)}`),
      '',
      t('deploy.recHeadWays', undefined, L),
      '',
      t('deploy.recWayRolledBack', undefined, L),
      t('deploy.recWayFailed', undefined, L),
      t('deploy.recWayUnknown', undefined, L),
      t('deploy.recWayHandover', undefined, L),
    ]
      .join('\n')
      .trimEnd() + '\n'
  );
}

export interface VerifyChecklistItem {
  id: string;
  phase: 'immediate' | 'follow-up';
  how: string;
  verdict: 'PENDING';
  evidence: string;
}

/**
 * `scripts/verify-checklist.template.json`: one immediate item per acceptance row (id `<pr>-smoke`, or
 * `<pr>-smoke-<n>` when the PR has several rows), then version-identity, site-available and the config extras.
 */
export function verifyChecklistTemplate(
  i: DeliveryDocInput,
  extra: ChecklistExtra[],
): { run_id: string; target_id: string; verified_by: ''; items: VerifyChecklistItem[] } {
  const items: VerifyChecklistItem[] = [];
  const item = (id: string, phase: 'immediate' | 'follow-up', how: string): void => {
    items.push({ id, phase, how, verdict: 'PENDING', evidence: '' });
  };
  for (const pr of i.prs) {
    const checks = prChecks(i, pr);
    checks.forEach((c, n) => item(checks.length === 1 ? `${pr}-smoke` : `${pr}-smoke-${n + 1}`, 'immediate', c.how));
  }
  item('version-identity', 'immediate', t('deploy.checkVersion', { version: i.targetShort }, i.locale));
  item('site-available', 'immediate', t('deploy.checkSite', undefined, i.locale));
  for (const e of extra) item(e.id, e.phase, cell(e.how));
  const seen = new Set<string>();
  for (const it of items) {
    if (seen.has(it.id)) fail('DELIVERY_DOC_INPUT', t(it.id.startsWith('sql2014-') ? 'deploy.docReservedId' : 'deploy.docDuplicateId', { id: it.id }));
    seen.add(it.id);
  }
  return { run_id: i.runId, target_id: i.targetId, verified_by: '', items };
}

/**
 * `<run>/recovery/rollback-checklist.template.json`: what the on-site engineer certifies after a rollback.
 * Only the restored version and the site, never the delivery's own smoke items (Ruling 11).
 * `previousSha` is the last verified version; null when none was recorded.
 */
export function rollbackChecklistTemplate(i: {
  locale: Locale;
  runId: string;
  targetId: string;
  previousSha: string | null;
}): { run_id: string; target_id: string; verified_by: ''; items: VerifyChecklistItem[] } {
  const version = i.previousSha
    ? t('deploy.checkVersion', { version: cell(i.previousSha.slice(0, 8)) }, i.locale)
    : t('deploy.rollbackCheckVersionNone', undefined, i.locale);
  const item = (id: string, how: string): VerifyChecklistItem => ({ id, phase: 'immediate', how, verdict: 'PENDING', evidence: '' });
  return {
    run_id: i.runId,
    target_id: i.targetId,
    verified_by: '',
    items: [item('version-identity', version), item('site-available', t('deploy.checkSite', undefined, i.locale))],
  };
}
