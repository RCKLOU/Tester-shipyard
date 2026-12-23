import { describe, expect, test } from 'vitest';
import { renderDeployAndRollback, renderProductionChecklist, renderRecoveryPlan, renderRecoveryRunPlan, verifyChecklistTemplate, type DeliveryDocInput, type RecoveryRunPlanInput } from '../../src/deploy/docs.js';
import { RepoConfig } from '../../src/project/profile.js';
import { t } from '../../src/i18n/index.js';

const step = (id: string) => ({ id, action: `do ${id}`, expected: `expected ${id}`, stop_if: `stop ${id}` });
const base = (over: Partial<DeliveryDocInput> = {}): DeliveryDocInput => ({
  locale: 'en',
  project: 'demo',
  runId: 'run-1',
  targetId: 'prod',
  targetLabel: 'Production',
  baselineShort: 'aaaaaaaa',
  targetShort: 'bbbbbbbb',
  prs: ['12', '13'],
  acceptance: {
    '12': [
      { role: 'admin', page: '/a', action: 'view list', expected: 'list shows', writes: 'no' },
      { role: 'admin', page: '/b', action: 'save form', expected: 'saved', writes: 'yes' },
    ],
    '13': [{ role: 'user', page: '/c', action: 'open', expected: 'ok', writes: '否' }],
  },
  runbook: {
    schema_version: '1.0',
    project_id: 'demo',
    target_id: 'prod',
    os: 'windows',
    status: 'CONFIRMED',
    backup_items: ['program'],
    migration_command: null,
    sections: { backup: [step('b1')], deploy: [step('d1')], verify: [step('v1')], rollback: [step('r1')] },
    rehearsal: [],
  },
  rehearsed: true,
  scripts: [
    { section: 'verify-package', file: '00_verify-package.ps1' },
    { section: 'backup', file: '10_backup.ps1' },
    { section: 'deploy', file: '40_deploy.ps1' },
    { section: 'verify', file: '60_verify.ps1' },
    { section: 'rollback', file: '90_rollback.ps1' },
  ],
  migrationBatches: [
    { group: 'day-before', file: '20_migrations-day-before.ps1', count: 1 },
    { group: 'after', file: '50_migrations-after.ps1', count: 2 },
    { group: 'rollback', file: '91_migrations-rollback.ps1', count: 1 },
  ],
  rollbackCount: 1,
  configKeys: [{ path: 'Web.config', added: ['NewKey'], removed: ['OldKey'] }],
  packageFingerprint: 'f'.repeat(64),
  ...over,
});
const pos = (text: string, s: string): number => {
  const i = text.indexOf(s);
  expect(i, s).toBeGreaterThan(-1);
  return i;
};

describe('03 deploy and rollback', () => {
  for (const locale of ['en', 'zh-TW'] as const) {
    test(`script order and numbering (${locale})`, () => {
      const md = renderDeployAndRollback(base({ locale }));
      const files = ['00_verify-package.ps1', '10_backup.ps1', '20_migrations-day-before.ps1', '40_deploy.ps1', '50_migrations-after.ps1', '60_verify.ps1'];
      const idx = files.map((f) => pos(md, f));
      expect([...idx].sort((a, b) => a - b)).toEqual(idx);
      const lines = md.split('\n').filter((l) => /^\d+\. /.test(l) && files.some((f) => l.includes(f)));
      expect(lines).toHaveLength(6);
      lines.forEach((l, n) => expect(l.startsWith(`${n + 1}. `)).toBe(true));
    });
  }
  test('batches absent are skipped; before batch sits between backup and deploy', () => {
    const md = renderDeployAndRollback(
      base({ migrationBatches: [{ group: 'before', file: '30_migrations-before.ps1', count: 1 }, { group: 'after', file: '50_migrations-after.ps1', count: 1 }] }),
    );
    expect(md).not.toContain('20_migrations-day-before');
    expect(pos(md, '10_backup.ps1')).toBeLessThan(pos(md, '30_migrations-before.ps1'));
    expect(pos(md, '30_migrations-before.ps1')).toBeLessThan(pos(md, '40_deploy.ps1'));
  });
  test('not rehearsed text near the top', () => {
    const md = renderDeployAndRollback(base({ rehearsed: false }));
    const note = t('deploy.docNotRehearsed', undefined, 'en');
    expect(md.slice(0, 600)).toContain(note);
    expect(renderDeployAndRollback(base())).not.toContain(note);
  });
  test('config key names, no values', () => {
    const md = renderDeployAndRollback(base());
    expect(md).toContain('Web.config');
    expect(md).toContain('NewKey');
    expect(md).toContain('OldKey');
    expect(md).not.toMatch(/\S=\S/);
  });
  for (const locale of ['en', 'zh-TW'] as const) {
    test(`changed key names are listed; an unparsed file says check by hand, not "none" (${locale})`, () => {
      const md = renderDeployAndRollback(
        base({
          locale,
          configKeys: [
            { path: 'Web.config', added: [], removed: [], changed: ['Timeout'] },
            { path: 'broken.config', added: [], removed: [], changed: [], manual: true },
          ],
        }),
      );
      const changedLine = md.split('\n').find((l) => l.includes('Web.config')) ?? '';
      expect(changedLine).toContain('Timeout');
      const manualLine = md.split('\n').find((l) => l.includes('broken.config')) ?? '';
      expect(manualLine).toBe(`- ${t('deploy.docConfigManual', { path: 'broken.config' }, locale)}`);
    });
  }
  test('PR text with a pipe or newline is escaped', () => {
    const md = renderDeployAndRollback(base({ prs: ['a|b\nc'] }));
    expect(md.split('\n').some((l) => l.includes('a/b c'))).toBe(true);
    expect(md).not.toContain('a|b');
  });
});

describe('04 production checklist', () => {
  test('writes rows become open-only, no-row PR gets a generic row', () => {
    const md = renderProductionChecklist(base({ prs: ['12', '13', '14'] }));
    expect(md).toContain(t('deploy.docOpenOnly', { role: 'admin', page: '/b' }, 'en'));
    expect(md).not.toContain('save form');
    expect(md).toContain('view list');
    expect(md).toContain(t('deploy.docGenericRow', { pr: '14' }, 'en'));
  });
  test('zh-TW writes marker is also recognised', () => {
    const md = renderProductionChecklist(base({ locale: 'zh-TW', acceptance: { '12': [{ role: 'r', page: '/p', action: 'act', expected: 'e', writes: '是' }] }, prs: ['12'] }));
    expect(md).toContain(t('deploy.docOpenOnly', { role: 'r', page: '/p' }, 'zh-TW'));
  });
  test('pipe and newline in PR text escaped in headings', () => {
    const md = renderProductionChecklist(base({ prs: ['a|b\nc'], acceptance: {} }));
    expect(md).not.toContain('a|b');
    expect(md.split('\n').some((l) => l.startsWith('#') && l.includes('a/b c'))).toBe(true);
  });
});

describe('05 recovery plan', () => {
  test('rollback batch named and data loss warned', () => {
    const md = renderRecoveryPlan(base());
    expect(md).toContain('90_rollback.ps1');
    expect(md).toContain('91_migrations-rollback.ps1');
    expect(pos(md, '90_rollback.ps1')).toBeLessThan(pos(md, '91_migrations-rollback.ps1'));
    expect(md).toContain(t('deploy.docDataLoss', undefined, 'en'));
  });
  test('no rollback batch line when rollbackCount is 0', () => {
    const md = renderRecoveryPlan(base({ rollbackCount: 0, migrationBatches: [{ group: 'after', file: '50_migrations-after.ps1', count: 1 }] }));
    expect(md).toContain('90_rollback.ps1');
    expect(md).not.toContain('91_migrations-rollback');
    expect(md).not.toContain(t('deploy.docDataLoss', undefined, 'en'));
  });
});

describe('verifyChecklistTemplate', () => {
  test('items and order', () => {
    const r = verifyChecklistTemplate(base(), [{ id: 'cache', phase: 'follow-up', how: 'check cache' }]);
    expect(r.run_id).toBe('run-1');
    expect(r.target_id).toBe('prod');
    expect(r.verified_by).toBe('');
    expect(r.items.map((i) => i.id)).toEqual(['12-smoke-1', '12-smoke-2', '13-smoke', 'version-identity', 'site-available', 'cache']);
    expect(r.items.every((i) => i.verdict === 'PENDING' && i.evidence === '')).toBe(true);
    expect(r.items.find((i) => i.id === 'cache')?.phase).toBe('follow-up');
    expect(r.items[0]?.phase).toBe('immediate');
  });
  test('PR without rows gets one generic item', () => {
    const r = verifyChecklistTemplate(base({ prs: ['14'], acceptance: {} }), []);
    expect(r.items.map((i) => i.id)).toEqual(['14-smoke', 'version-identity', 'site-available']);
  });
});

describe('RepoConfig delivery.checklist', () => {
  const cfg = (checklist: unknown) => RepoConfig.safeParse({ commands: { test: 'npm test' }, delivery: { checklist } });
  test('ids must be safe tokens, max 20', () => {
    expect(cfg([{ id: 'ok-1', phase: 'immediate', how: 'x' }]).success).toBe(true);
    expect(cfg([{ id: 'bad id', phase: 'immediate', how: 'x' }]).success).toBe(false);
    expect(cfg([{ id: 'a', phase: 'later', how: 'x' }]).success).toBe(false);
    expect(cfg(Array.from({ length: 21 }, (_, i) => ({ id: `i${i}`, phase: 'immediate', how: 'x' }))).success).toBe(false);
  });
});

describe('review fixes', () => {
  test('05 warns before the rollback batch step and says what it does', () => {
    const md = renderRecoveryPlan(base());
    expect(pos(md, t('deploy.docDataLoss', undefined, 'en'))).toBeLessThan(pos(md, '91_migrations-rollback.ps1'));
    expect(md).toContain('restores the database from the backup');
  });
  test('rollbackCount above 0 without a rollback batch entry throws', () => {
    expect(() => renderRecoveryPlan(base({ migrationBatches: [] }))).toThrow(/rollback/);
  });
  for (const locale of ['en', 'zh-TW'] as const) {
    test(`not rehearsed notice in 03, 04 and 05 (${locale})`, () => {
      const note = t('deploy.docNotRehearsed', undefined, locale);
      for (const r of [renderDeployAndRollback, renderProductionChecklist, renderRecoveryPlan]) {
        expect(r(base({ locale, rehearsed: false }))).toContain(note);
        expect(r(base({ locale }))).not.toContain(note);
      }
    });
    test(`03 approval expiry notice and 05 in ${locale}`, () => {
      const md = renderDeployAndRollback(base({ locale }));
      expect(md.slice(0, 700)).toContain(t('deploy.docApprovalExpiry', undefined, locale));
      const rp = renderRecoveryPlan(base({ locale }));
      expect(rp).toContain('90_rollback.ps1');
      expect(rp).toContain(t('deploy.docDataLoss', undefined, locale));
    });
  }
  test('runbook steps, backup items and none-branch render', () => {
    const rb = base().runbook;
    rb.sections.deploy = [{ id: 'd1', action: 'Copy files.', expected: 'copied', stop_if: 'error' }];
    const md = renderDeployAndRollback(base({ runbook: rb, configKeys: [{ path: 'a.config', added: ['K'], removed: [] }] }));
    expect(md).toContain('program');
    expect(md).toContain('1. Copy files. Expected: copied. Stop if: error');
    expect(md).not.toContain('..');
    expect(md).toContain(t('deploy.docConfigNone', undefined, 'en'));
  });
  test('duplicate checklist ids throw', () => {
    expect(() => verifyChecklistTemplate(base(), [{ id: 'version-identity', phase: 'immediate', how: 'x' }])).toThrow();
    expect(() => verifyChecklistTemplate(base(), [{ id: '13-smoke', phase: 'immediate', how: 'x' }])).toThrow();
    expect(() => verifyChecklistTemplate(base(), [{ id: 'a', phase: 'immediate', how: 'x' }, { id: 'a', phase: 'immediate', how: 'y' }])).toThrow();
  });
});

describe('03 logs folder notice', () => {
  for (const locale of ['en', 'zh-TW'] as const) {
    test(`03 tells the engineer not to copy logs/ from another machine (${locale})`, () => {
      const md = renderDeployAndRollback(base({ locale }));
      expect(md).toContain(t('deploy.docLogsNotice', undefined, locale));
      expect(md).toContain('logs/');
    });
  }
});

describe('recovery run plan', () => {
  const rec = (over: Partial<RecoveryRunPlanInput> = {}): RecoveryRunPlanInput => ({
    locale: 'en',
    project: 'demo',
    runId: 'run-1',
    targetId: 'prod',
    previousSha: 'a'.repeat(40),
    failedSha: 'b'.repeat(40),
    deployResult: 'failed',
    backup: { backup_ref: 'nightly-0412', restorable: 'yes', items: ['program', 'database'] },
    hasDbChange: true,
    rollbackScript: '90_rollback.ps1',
    ...over,
  });
  test('step 3 names the rollback script it was given', () => {
    expect(renderRecoveryRunPlan(rec())).toContain('90_rollback.ps1');
    const sh = renderRecoveryRunPlan(rec({ rollbackScript: '90_rollback.sh' }));
    expect(sh).toContain('90_rollback.sh');
    expect(sh).not.toContain('.ps1');
  });
  for (const locale of ['en', 'zh-TW'] as const) {
    test(`snapshot (${locale})`, () => {
      expect(renderRecoveryRunPlan(rec({ locale }))).toMatchSnapshot();
    });
    test(`none-recorded branches (${locale})`, () => {
      const md = renderRecoveryRunPlan(rec({ locale, previousSha: null, backup: null, hasDbChange: false }));
      expect(md).toContain(t('deploy.recPrevNone', undefined, locale));
      expect(md).toContain(t('deploy.recBackupNone', undefined, locale));
      expect(md).toContain(t('deploy.recNoDb', undefined, locale));
    });
  }
});
