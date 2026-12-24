import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { loadRepoConfig } from '../../src/project/profile.js';
import { sha256Text } from '../../src/core/hash.js';
import { git } from '../../src/core/git.js';
import { RepoConfig, repoConfigSha } from '../../src/project/profile.js';
import { tmp } from '../helpers/project.js';
import { makeRepo } from '../helpers/repo.js';

let dir: string;
let outer: string;
beforeEach(() => {
  outer = tmp('shipyard-rc-');
  dir = path.join(outer, 'repo');
  makeRepo(dir, { 'README.txt': 'x' }); // a committed repo without a config
});
afterEach(() => fs.rmSync(outer, { recursive: true, force: true }));

/** Commits `shipyard.config.json` with `text` into the repo. */
function commitConfig(text: string): void {
  fs.writeFileSync(path.join(dir, 'shipyard.config.json'), text);
  git(['add', '-A'], dir);
  git(['-c', 'user.name=Fixture User', '-c', ['user.email=fixture', 'example.invalid'].join('@'), 'commit', '-q', '-m', 'cfg'], dir);
}

test('absent file gives node preset defaults and the absent sentinel', () => {
  const { config, sha256 } = loadRepoConfig(dir, 'node');
  expect(sha256).toBe('absent');
  expect(config.commands).toMatchObject({
    install: 'npm ci',
    build: 'npm run build --if-present',
    test: 'npm test',
    test_report: 'reports/junit.xml',
    package: 'npm pack --pack-destination {{out}}',
    package_output: '{{out}}',
    start_site: null,
  });
  expect(config.smoke?.login_url_regex).toBe('/(login|signin)\\b');
  expect(config.change_kinds?.map((k) => k.kind)).toEqual(['dependency', 'config', 'migration', 'test']);
});

test('absent file without a preset fails REPO_CONFIG_INVALID (no test command)', () => {
  expect(() => loadRepoConfig(dir)).toThrowError(expect.objectContaining({ code: 'REPO_CONFIG_INVALID' }));
});

test('file overrides preset per key and its sha is the file hash', () => {
  const text = JSON.stringify({ preset: 'node', commands: { test: 'npm run check' } });
  commitConfig(text);
  const { config, sha256 } = loadRepoConfig(dir);
  expect(config.commands.test).toBe('npm run check');
  expect(config.commands.install).toBe('npm ci');
  expect(sha256).toBe(sha256Text(text));
  expect(sha256).not.toBe('absent');
});

test('file without preset and without commands.test is REPO_CONFIG_INVALID', () => {
  commitConfig(JSON.stringify({ commands: { build: 'make' } }));
  expect(() => loadRepoConfig(dir)).toThrowError(expect.objectContaining({ code: 'REPO_CONFIG_INVALID' }));
});

test('unknown preset and invalid JSON are REPO_CONFIG_INVALID', () => {
  commitConfig(JSON.stringify({ preset: 'rails', commands: { test: 'x' } }));
  expect(() => loadRepoConfig(dir)).toThrowError(expect.objectContaining({ code: 'REPO_CONFIG_INVALID' }));
  commitConfig('{ nope');
  expect(() => loadRepoConfig(dir)).toThrowError(expect.objectContaining({ code: 'REPO_CONFIG_INVALID' }));
});

test('loadRepoConfig and repoConfigSha hash the same committed bytes even with an autocrlf checkout', () => {
  const text = JSON.stringify({ preset: 'node', commands: { test: 'npm test' } }, null, 2) + '\n';
  commitConfig(text);
  // Re-checkout with CRLF conversion so the working-tree file differs from the committed blob.
  git(['config', 'core.autocrlf', 'true'], dir);
  fs.rmSync(path.join(dir, 'shipyard.config.json'));
  expect(git(['checkout', '--', 'shipyard.config.json'], dir).code).toBe(0);
  expect(fs.readFileSync(path.join(dir, 'shipyard.config.json'), 'utf8')).toContain('\r\n');
  expect(loadRepoConfig(dir).sha256).toBe(repoConfigSha(dir));
  expect(repoConfigSha(dir)).toBe(sha256Text(text));
});

test('a directory that is not a git repo is REPO_CONFIG_UNREADABLE, not absent', () => {
  const plain = path.join(outer, 'plain');
  fs.mkdirSync(plain);
  expect(() => repoConfigSha(plain)).toThrowError(expect.objectContaining({ code: 'REPO_CONFIG_UNREADABLE' }));
  expect(() => loadRepoConfig(plain, 'node')).toThrowError(expect.objectContaining({ code: 'REPO_CONFIG_UNREADABLE' }));
});

test('a regex field that does not compile is REPO_CONFIG_INVALID with the field path', () => {
  const bad = (over: Record<string, unknown>) => commitConfig(JSON.stringify({ preset: 'node', ...over }));
  const cases: [Record<string, unknown>, string][] = [
    [{ change_kinds: [{ kind: 'x', regex: '(' }] }, 'change_kinds.0.regex'],
    [{ risk: { sensitive_path_regex: '[' } }, 'risk.sensitive_path_regex'],
    [{ smoke: { login_url_regex: '*x', allow_origins: [] } }, 'smoke.login_url_regex'],
  ];
  for (const [over, field] of cases) {
    bad(over);
    expect(() => loadRepoConfig(dir)).toThrowError(
      expect.objectContaining({ code: 'REPO_CONFIG_INVALID', message: expect.stringContaining(`${field}: not a valid regular expression`) }),
    );
  }
});

test('B5: prod_verify.web_root refuses absolute paths and .. segments', () => {
  const parse = (web_root: string) => RepoConfig.safeParse({ preset: 'node', commands: {}, prod_verify: { web_root } }).success;
  for (const bad of ['/site', '\\site', 'C:\\site', 'c:/site', 'site/../..', '..', 'a\\..\\b']) expect(parse(bad), bad).toBe(false);
  for (const ok of ['', 'site', 'src/Web', 'src\\Web', 'a..b']) expect(parse(ok), ok).toBe(true);
});

const PRESET_TEST: Record<string, string> = {
  python: 'python -m pytest --junitxml=reports/junit.xml',
  dotnet: 'dotnet test --no-build -c Release --results-directory TestResults --logger "junit;LogFileName=junit.xml"',
  'dotnet-webforms': 'powershell -NoProfile -ExecutionPolicy Bypass -File tools/shipyard/test.ps1',
};

test.each(Object.keys(PRESET_TEST))('preset %s loads, validates and compiles every regex', (name) => {
  const { config } = loadRepoConfig(dir, name);
  expect(config.preset).toBe(name);
  expect(config.commands.test).toBe(PRESET_TEST[name]);
  for (const k of config.change_kinds ?? []) expect(() => new RegExp(k.regex, 'i')).not.toThrow();
  for (const r of config.config_read_patterns ?? []) expect(() => new RegExp(r, 'i')).not.toThrow();
  const login = new RegExp(config.smoke!.login_url_regex, 'i');
  expect(login.test('/app/login')).toBe(true);
  expect(login.test('/app/loginhelp')).toBe(false);
});

test.each(['python', 'dotnet', 'dotnet-webforms'])('preset %s carries no item of the original project (spec L125)', (name) => {
  const text = fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'presets', `${name}.json`), 'utf8');
  expect(text).not.toMatch(/AppErrorLog|PageAccessLog/i);
});

test('dotnet-webforms: a repo checklist replaces the preset checklist (arrays replace)', () => {
  commitConfig(JSON.stringify({ preset: 'dotnet-webforms', delivery: { checklist: [{ id: 'mine', phase: 'follow-up', how: 'x' }] } }));
  expect(loadRepoConfig(dir).config.delivery?.checklist).toEqual([{ id: 'mine', phase: 'follow-up', how: 'x' }]);
});

test('dotnet-webforms defaults: page check package rules, .aspx pages and two generic checklist items', () => {
  const { config } = loadRepoConfig(dir, 'dotnet-webforms');
  expect(config.package).toMatchObject({ forbidden_paths: ['Web.config', '*.pdb'], required: ['bin/*.dll'] });
  expect(config.prod_verify).toEqual({ page_extensions: ['.aspx'], web_root: '' });
  expect(config.delivery?.checklist?.map((c) => c.id)).toEqual(['error-log-clean', 'app-pool-running']);
  expect(config.commands.stage_start).toBe('"%ProgramFiles%\\IIS Express\\iisexpress.exe" /path:{{site_dir}} /port:{{port}}');
});

test('an unknown preset name is still REPO_CONFIG_INVALID', () => {
  expect(() => loadRepoConfig(dir, 'rails')).toThrowError(expect.objectContaining({ code: 'REPO_CONFIG_INVALID' }));
});

test('migrations.rule_packs parses without a glob and defaults to []', () => {
  commitConfig(JSON.stringify({ preset: 'node', migrations: { rule_packs: ['sqlserver-2014'] } }));
  const { config } = loadRepoConfig(dir);
  expect(config.migrations?.glob).toBeUndefined();
  expect(config.migrations?.rule_packs).toEqual(['sqlserver-2014']);
  commitConfig(JSON.stringify({ preset: 'node', migrations: { glob: 'db/*.sql' } }));
  expect(loadRepoConfig(dir).config.migrations?.rule_packs).toEqual([]);
});

test('an unknown rule pack is REPO_CONFIG_INVALID', () => {
  commitConfig(JSON.stringify({ preset: 'node', migrations: { glob: 'db/*.sql', rule_packs: ['mysql'] } }));
  expect(() => loadRepoConfig(dir)).toThrowError(expect.objectContaining({ code: 'REPO_CONFIG_INVALID' }));
});
