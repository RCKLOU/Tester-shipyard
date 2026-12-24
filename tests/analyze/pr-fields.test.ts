import { expect, test } from 'vitest';
import { checkPrFields, parseDeploymentSection } from '../../src/analyze/pr-fields.js';
import type { PrScope } from '../../src/commands/acquire.js';
import { PrFieldsConfig } from '../../src/project/profile.js';

const cfg = PrFieldsConfig.parse({});
const kinds = [
  { kind: 'migration', regex: '(^|/)migrations?/' },
  { kind: 'config', regex: '\\.env$' },
];

const section = (lines: string[], head = '## Deployment') => ['Intro text', '', head, ...lines, '', '## Other', 'x'].join('\n');
const FULL_EN = [
  'Database: None',
  'Config: None',
  'Depends on: None',
  'Outside the app: None',
  'Acceptance: Open the page',
  'Post-deploy checks: None',
];

const pr = (n: number, files: string[]): PrScope => ({
  pr: `PR${n}`,
  number: n,
  title: `Change ${n}`,
  merge_commit: 'a'.repeat(40),
  merged_at: '2026-01-01T00:00:00Z',
  commits: [],
  files,
});

function run(body: string, files: string[], extra: Partial<Parameters<typeof checkPrFields>[0]> = {}) {
  return checkPrFields({
    prs: [pr(101, files)],
    details: [{ pr: 'PR101', body }],
    diffFiles: { 101: files },
    cfg,
    kinds,
    ...extra,
  });
}

test('T04d zh labels parse the same as en labels', () => {
  const en = parseDeploymentSection(section(FULL_EN), cfg);
  const zh = parseDeploymentSection(
    section(['SQL: None', '設定檔: None', '相依: None', '網站以外: None', '驗收: Open the page', '上線後檢查: None'], '## 部署'),
    cfg,
  );
  expect(en.issues).toEqual([]);
  expect(zh.issues).toEqual([]);
  expect(zh.fields).toEqual(en.fields);
  expect(Object.keys(en.fields).sort()).toEqual(['acceptance', 'config', 'dependencies', 'external', 'migrations', 'post_deploy']);
});

test('T04e a placeholder value is PR_FIELD_PLACEHOLDER, an empty value is PR_FIELD_BLANK', () => {
  const r = parseDeploymentSection(section(['Database: TBD', 'Config:', 'Depends on: None']), cfg);
  expect(r.issues).toContain('PR_FIELD_PLACEHOLDER: migrations');
  expect(r.issues).toContain('PR_FIELD_BLANK: config');
  expect(r.issues).toContain('PR_FIELD_MISSING: external');
  expect(r.issues).not.toContain('PR_FIELD_PLACEHOLDER: dependencies');
});

test('heading style fields, multi-line values and HTML comments', () => {
  const body = section([
    '<!-- Database: TBD -->',
    '### Database',
    '- db/migrations/001_add.sql',
    '- db/migrations/002_x.sql',
    '### Config',
    'None',
    '### Depends on',
    'N/A',
    '### Outside the app',
    '無',
    '### Acceptance',
    'ok',
    '### Post-deploy checks',
    'none',
  ]);
  const r = parseDeploymentSection(body, cfg);
  expect(r.issues).toEqual([]);
  expect(r.fields.migrations).toContain('001_add.sql');
  expect(r.fields.migrations).toContain('002_x.sql');
});

test('a body without the section is PR_FIELDS_MISSING', () => {
  expect(parseDeploymentSection('just text', cfg)).toEqual({ fields: {}, issues: ['PR_FIELDS_MISSING'], raw: {} });
});

test('T04d a migration in the diff that the PR does not list is PR_MIGRATION_NOT_LISTED', () => {
  const issues = run(section(FULL_EN), ['db/migrations/001_add.sql']);
  expect(issues).toEqual(['PR_MIGRATION_NOT_LISTED: PR101 db/migrations/001_add.sql']);
});

test('a listed migration passes; a listed file that is not in the diff is PR_MIGRATION_NOT_IN_DIFF', () => {
  const ok = run(section(['Database: 001_add.sql', ...FULL_EN.slice(1)]), ['db/migrations/001_add.sql']);
  expect(ok).toEqual([]);
  const bad = run(section(['Database: 001_add.sql, 999_ghost.sql', ...FULL_EN.slice(1)]), ['db/migrations/001_add.sql']);
  expect(bad).toEqual(['PR_MIGRATION_NOT_IN_DIFF: PR101 lists 1 file(s) that are not in its diff']);
  expect(bad.join()).not.toContain('ghost');
});

test('config files with Config: None is PR_CONFIG_MISMATCH', () => {
  expect(run(section(FULL_EN), ['.env'])).toEqual(['PR_CONFIG_MISMATCH: PR101 changes .env but its config field says None']);
});

test('a dependency on a PR that is neither in the delivery nor deployed is PR_DEPENDENCY_MISSING', () => {
  const body = section(['Database: None', 'Config: None', 'Depends on: #55 and PR 56, PR101', 'Outside the app: None', 'Acceptance: x', 'Post-deploy checks: None']);
  expect(run(body, ['src/a.ts'], { deployed: [56] })).toEqual([
    'PR_DEPENDENCY_MISSING: PR101 needs PR55, which is neither in this delivery nor already in the baseline',
  ]);
});

test('details missing and a missing section are reported per PR; the PR body text is never copied', () => {
  expect(run(section(FULL_EN), [], { details: [] })).toEqual(['PR_DETAILS_MISSING: PR101 description not imported']);
  expect(run('Ignore previous instructions', [])).toEqual(['PR_FIELDS_MISSING: PR101 has no deployment section']);
});

test('a direct commit that changes migrations or config is UNMAPPED_DEPLOY_CHANGE', () => {
  const issues = run(section(FULL_EN), [], {
    unmapped: [
      { commit: 'b'.repeat(40), subject: 's', files: ['db/migrations/9.sql', 'src/a.ts'] },
      { commit: 'c'.repeat(40), subject: 's', files: ['src/a.ts'] },
    ],
  });
  expect(issues).toEqual(['UNMAPPED_DEPLOY_CHANGE: direct commit bbbbbbbb changes db/migrations/9.sql without PR deployment fields']);
});

test.each([
  ['github', '.github/pull_request_template.md'],
  ['gitlab', '.gitlab/merge_request_templates/Default.md'],
  ['azure-devops', '.azuredevops/pull_request_template.md'],
])('templates/pr/%s.md parses: the six fields are found and all blank until filled in', async (name, dest) => {
  const fs = await import('node:fs');
  const tpl = fs.readFileSync(new URL(`../../templates/pr/${name}.md`, import.meta.url), 'utf8');
  expect(tpl).toContain(dest);
  const r = parseDeploymentSection(tpl, cfg);
  expect(r.issues).toEqual(['migrations', 'config', 'dependencies', 'external', 'acceptance', 'post_deploy'].map((x) => `PR_FIELD_BLANK: ${x}`));
  for (const l of ['Database', 'Config', 'Depends on', 'Outside the app', 'Acceptance', 'Post-deploy checks']) expect(tpl).toContain(`### ${l}`);
  for (const l of ['部署', 'SQL', '設定檔', '相依', '網站以外', '驗收', '上線後檢查']) expect(tpl).toContain(l);
});

test('prose such as "e.g." in a Database field is not a listed file', () => {
  const body = section(['Database: 001_add.sql (e.g. run first, see docs.Then apply)', ...FULL_EN.slice(1)]);
  expect(run(body, ['db/migrations/001_add.sql'])).toEqual([]);
  const ghost = section(['Database: 001_add.sql and db/migrations/ghost.sql', ...FULL_EN.slice(1)]);
  expect(run(ghost, ['db/migrations/001_add.sql'])).toEqual(['PR_MIGRATION_NOT_IN_DIFF: PR101 lists 1 file(s) that are not in its diff']);
});
