import { expect, test } from 'vitest';
import { configReads } from '../../src/analyze/changes.js';
import { checkPrFields } from '../../src/analyze/pr-fields.js';
import type { PrScope } from '../../src/commands/acquire.js';
import { PrFieldsConfig, RepoConfig } from '../../src/project/profile.js';

const PATTERNS = ['process\\.env\\.([A-Z0-9_]+)', 'process\\.env\\[[\'"]([^\'"]+)[\'"]\\]'];
// A harmless placeholder; a config value must never appear in any output.
const PLACEHOLDER = 'zz-placeholder-7781';

test('T14h new reads of process.env are found with dot and bracket forms; the files are listed', () => {
  const r = configReads({
    files: [
      { path: 'src/a.ts', before: '', after: 'const u = process.env.API_URL;\nconst k = process.env["KEY_B"];' },
      { path: 'src/b.ts', before: '', after: 'x(process.env.API_URL, process.env.api_mixed)' },
    ],
    patterns: PATTERNS,
  });
  expect(r).toEqual([
    { key: 'API_URL', files: ['src/a.ts', 'src/b.ts'] },
    { key: 'KEY_B', files: ['src/a.ts'] },
    { key: 'api_mixed', files: ['src/b.ts'] },
  ]);
});

test('T14i a key the base already read is not reported', () => {
  const r = configReads({
    files: [{ path: 'src/a.ts', before: 'process.env.OLD_KEY', after: 'process.env.OLD_KEY; process.env.NEW_KEY' }],
    patterns: PATTERNS,
  });
  expect(r).toEqual([{ key: 'NEW_KEY', files: ['src/a.ts'] }]);
});

test('no patterns means no reads; the result never carries text from the files', () => {
  expect(configReads({ files: [{ path: 'a.ts', before: '', after: 'process.env.X' }], patterns: [] })).toEqual([]);
  const r = configReads({ files: [{ path: 'a.ts', before: '', after: `process.env.X_KEY = '${PLACEHOLDER}'` }], patterns: PATTERNS });
  expect(JSON.stringify(r)).not.toContain(PLACEHOLDER);
});

test('profile: read patterns default to none, compile with flag i and need a capture group; schedule_dirs default to []', () => {
  const base = { commands: { test: 't' } };
  expect(RepoConfig.parse(base).config_read_patterns).toBeUndefined();
  expect(RepoConfig.parse({ ...base, config_read_patterns: PATTERNS }).config_read_patterns).toEqual(PATTERNS);
  expect(RepoConfig.safeParse({ ...base, config_read_patterns: ['(unclosed'] }).success).toBe(false);
  expect(RepoConfig.safeParse({ ...base, config_read_patterns: ['no_group'] }).success).toBe(false);
  expect(RepoConfig.parse({ ...base, migrations: { glob: 'm/**' } }).migrations?.schedule_dirs).toEqual([]);
});

const cfg = PrFieldsConfig.parse({});
const pr = (n: number, files: string[]): PrScope => ({
  pr: `PR${n}`,
  number: n,
  title: `Change ${n}`,
  merge_commit: 'a'.repeat(40),
  merged_at: '2026-01-01T00:00:00Z',
  commits: [],
  files,
});
const body = (config: string) =>
  ['## Deployment', 'Database: None', `Config: ${config}`, 'Depends on: None', 'Outside the app: None', 'Acceptance: x', 'Post-deploy checks: None'].join('\n');
const check = (config: string, prFiles = ['src/a.ts']) =>
  checkPrFields({
    prs: [pr(101, prFiles)],
    details: [{ pr: 'PR101', body: body(config) }],
    diffFiles: { 101: [] },
    cfg,
    kinds: [],
    configReads: [{ key: 'API_URL', files: ['src/a.ts'] }],
  });

test('T14i a new read key the config field does not name is PR_CONFIG_KEY_NOT_LISTED', () => {
  expect(check('None')).toEqual(['PR_CONFIG_KEY_NOT_LISTED: PR101 code reads the new config key API_URL but its config field says None']);
  expect(check('OTHER_KEY: set it')).toEqual(['PR_CONFIG_KEY_NOT_LISTED: PR101 code reads the new config key API_URL but its config field does not name it']);
  expect(check('api_url: the service address')).toEqual([]);
});

test('a read in a file of another PR is not this PR\'s issue', () => {
  expect(check('None', ['src/b.ts'])).toEqual([]);
});
