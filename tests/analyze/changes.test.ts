import { expect, test } from 'vitest';
import { changeKind, configKeys, globToRegex, kindRules } from '../../src/analyze/changes.js';
import { classifyChange } from '../../src/commands/acquire.js';

const rules = [
  { kind: 'migration', regex: '(^|/)migrations?/' },
  { kind: 'config', regex: '\\.env$' },
];

test('changeKind returns the first matching rule, else code', () => {
  expect(changeKind('db/migrations/001.sql', rules)).toBe('migration');
  expect(changeKind('.env', rules)).toBe('config');
  expect(changeKind('src/a.ts', rules)).toBe('code');
  expect(changeKind('DB/Migrations/001.sql', rules)).toBe('migration');
  expect(changeKind('x/.env', [{ kind: 'first', regex: 'x' }, { kind: 'second', regex: '\\.env$' }])).toBe('first');
});

test('acquire classifyChange is the same rule engine', () => {
  for (const f of ['db/migrations/1.sql', '.env', 'src/a.ts']) expect(classifyChange(f, rules)).toBe(changeKind(f, rules));
});

test('configKeys reads dotted paths from json and never returns values', () => {
  const keys = configKeys('config/app.json', JSON.stringify({ api: { url: 'v-secret-1', retries: 3 }, name: 'n' }));
  expect(keys).toEqual(['api.retries', 'api.url', 'name']);
  expect(JSON.stringify(keys)).not.toContain('v-secret-1');
  expect(configKeys('config/app.json', '{not json')).toEqual([]);
});

test('configKeys reads KEY names from .env files', () => {
  const keys = configKeys('.env', '# comment\nAPI_URL=value-9f3a\nexport TOKEN_X = abc\n\nbad line\n');
  expect(keys).toEqual(['API_URL', 'TOKEN_X']);
  expect(configKeys('deploy/prod.env', 'A=1\n')).toEqual(['A']);
  expect(configKeys('.env.local', 'B=1\n')).toEqual(['B']);
});

test('configKeys reads nested yaml keys line by line', () => {
  const yml = ['server:', '  port: 8080', '  tls:', '    enabled: true', 'name: demo # note', 'list:', '  - a', '  - b'].join('\n');
  expect(configKeys('config/app.yml', yml)).toEqual(['list', 'name', 'server.port', 'server.tls.enabled']);
  expect(configKeys('c.yaml', 'a: 1\n')).toEqual(['a']);
});

test('configKeys reads appSettings and connectionStrings names from xml configs', () => {
  const xml =
    '<configuration><appSettings><add key="Mode" value="x-secret"/><add key="Other" value="y"/></appSettings>' +
    '<connectionStrings><add name="Main" connectionString="Server=s;Password=p"/></connectionStrings></configuration>';
  const keys = configKeys('Web.config', xml);
  expect(keys).toEqual(['appSettings/Mode', 'appSettings/Other', 'connectionStrings/Main']);
  expect(JSON.stringify(keys)).not.toContain('x-secret');
  expect(configKeys('app.xml', '<configuration><appSettings><add key="One" value="1"/></appSettings></configuration>')).toEqual(['appSettings/One']);
  expect(configKeys('Web.config', '<configuration><unclosed>')).toEqual([]);
});

test('globToRegex: ** crosses directories, * and ? stay in one segment, matching is case-insensitive', () => {
  const m = (g: string, p: string) => new RegExp(globToRegex(g), 'i').test(p);
  expect(m('db/migrate/**/*.sql', 'db/migrate/2026/001.sql')).toBe(true);
  expect(m('db/migrate/**/*.sql', 'db/migrate/001.sql')).toBe(true);
  expect(m('db/migrate/**/*.sql', 'DB/Migrate/a/b/c.SQL')).toBe(true);
  expect(m('deploy/*.env', 'deploy/prod.env')).toBe(true);
  expect(m('deploy/*.env', 'deploy/x/prod.env')).toBe(false);
  expect(m('a?.txt', 'ab.txt')).toBe(true);
  expect(m('a?.txt', 'a/.txt')).toBe(false);
  expect(m('a.b', 'axb')).toBe(false);
});

test('kindRules puts migrations.glob first, then config_files, then change_kinds', () => {
  const rules = kindRules({
    migrations: { glob: 'db/**/*.sql' },
    config_files: ['db/*.env'],
    change_kinds: [{ kind: 'docs', regex: '\\.env$' }],
  });
  expect(changeKind('db/x/1.sql', rules)).toBe('migration');
  expect(changeKind('db/prod.env', rules)).toBe('config');
  expect(changeKind('other/prod.env', rules)).toBe('docs');
  expect(changeKind('src/a.ts', rules)).toBe('code');
});

test('kindRules has no migration rule when migrations has rule_packs but no glob', () => {
  const rules = kindRules({ migrations: { rule_packs: ['sqlserver-2014'], schedule_dirs: [] } });
  expect(rules.some((r) => r.kind === 'migration')).toBe(false);
});
