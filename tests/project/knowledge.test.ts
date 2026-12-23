import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { git } from '../../src/core/git.js';
import {
  compareKnowledge,
  fingerprintAt,
  fingerprintHash,
  knowledgeCategory,
  knowledgeRules,
  type KnowledgeFiles,
} from '../../src/project/knowledge.js';
import { RepoConfig, loadRepoConfig } from '../../src/project/profile.js';
import { tmp } from '../helpers/project.js';
import { makeRepo } from '../helpers/repo.js';

let outer: string;
let dir: string;
beforeEach(() => {
  outer = tmp('shipyard-kn-');
  dir = path.join(outer, 'repo');
});
afterEach(() => fs.rmSync(outer, { recursive: true, force: true }));

const builtIn = knowledgeRules(null);
const nodeRules = (): ReturnType<typeof knowledgeRules> => {
  makeRepo(dir, { 'README.txt': 'x' });
  return knowledgeRules(loadRepoConfig(dir, 'node').config);
};

function commit(files: Record<string, string | null>): string {
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, ...rel.split('/'));
    if (content === null) fs.rmSync(p, { force: true });
    else {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content);
    }
  }
  git(['add', '-A'], dir);
  git(['commit', '-q', '-m', 'change'], dir);
  return git(['rev-parse', 'HEAD'], dir).out[0]!;
}

test('built-in categories follow the 1.3.0 rules', () => {
  expect(knowledgeCategory('a.sln', builtIn)).toBe('build');
  expect(knowledgeCategory('package.json', builtIn)).toBe('build');
  expect(knowledgeCategory('.github/workflows/ci.yml', builtIn)).toBe('ci');
  expect(knowledgeCategory('docs/deploy-guide.md', builtIn)).toBe('deploy-doc');
  expect(knowledgeCategory('docs/部署說明.md', builtIn)).toBe('deploy-doc');
  expect(knowledgeCategory('web.config', builtIn)).toBe('config');
  expect(knowledgeCategory('migrations/001.sql', builtIn)).toBe('db-migration');
  expect(knowledgeCategory('src/app.ts', builtIn)).toBeNull();
});

test('node preset rules make .env and config json files config', () => {
  const rules = nodeRules();
  expect(knowledgeCategory('.env.example', rules)).toBe('config');
  expect(knowledgeCategory('config/app.json', rules)).toBe('config');
});

test('exclude_regex wins over every category', () => {
  const rules = knowledgeRules({ knowledge: { exclude_regex: ['(^|/)docs/[^/]*deploy-note[^/]*\\.md$', '^package\\.json$'] } });
  expect(knowledgeCategory('docs/pr12-deploy-note.md', rules)).toBeNull();
  expect(knowledgeCategory('package.json', rules)).toBeNull();
  expect(knowledgeCategory('docs/deploy-guide.md', rules)).toBe('deploy-doc');
});

test('fingerprintAt reads the committed blob, not the working tree', () => {
  const { sha } = makeRepo(dir, { 'package.json': '{"name":"a"}', 'src/a.ts': 'x' });
  const before = fingerprintAt(dir, sha, builtIn);
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"b"}');
  expect(fingerprintAt(dir, sha, builtIn)).toEqual(before);
  expect(Object.keys(before)).toEqual(['package.json']);
  expect(before['package.json']!.category).toBe('build');
});

test('config files hash key names only; unparsable config is marked unparsed', () => {
  const { sha } = makeRepo(dir, { 'web.config': '<configuration><appSettings><add key="A" value="1"/></appSettings></configuration>' });
  const a = fingerprintAt(dir, sha, builtIn)['web.config']!.hash;
  const valueChanged = commit({ 'web.config': '<configuration><appSettings><add key="A" value="2"/></appSettings></configuration>' });
  expect(fingerprintAt(dir, valueChanged, builtIn)['web.config']!.hash).toBe(a);
  const keyAdded = commit({
    'web.config': '<configuration><appSettings><add key="A" value="2"/><add key="B" value="3"/></appSettings></configuration>',
  });
  expect(fingerprintAt(dir, keyAdded, builtIn)['web.config']!.hash).not.toBe(a);
  const broken = commit({ 'web.config': '<configuration><appSettings>' });
  expect(fingerprintAt(dir, broken, builtIn)['web.config']!.hash).toMatch(/^unparsed:/);
});

test('fingerprintHash does not depend on key order', () => {
  const a: KnowledgeFiles = { 'a.sln': { category: 'build', hash: '1' }, 'web.config': { category: 'config', hash: '2' } };
  const b: KnowledgeFiles = { 'web.config': { category: 'config', hash: '2' }, 'a.sln': { category: 'build', hash: '1' } };
  expect(fingerprintHash(a)).toBe(fingerprintHash(b));
  expect(fingerprintHash(a)).not.toBe(fingerprintHash({ ...a, 'a.sln': { category: 'build', hash: '9' } }));
});

test('compareKnowledge reports added, modified and removed files', () => {
  const base: KnowledgeFiles = {
    'a.sln': { category: 'build', hash: '1' },
    '.github/workflows/ci.yml': { category: 'ci', hash: '2' },
  };
  const current: KnowledgeFiles = {
    'a.sln': { category: 'build', hash: '9' },
    'migrations/001.sql': { category: 'db-migration', hash: '3' },
  };
  const r = compareKnowledge(base, current, builtIn);
  expect(r.changes).toEqual([
    { path: '.github/workflows/ci.yml', category: 'ci', change: 'removed' },
    { path: 'a.sln', category: 'build', change: 'modified' },
    { path: 'migrations/001.sql', category: 'db-migration', change: 'added' },
  ]);
  expect(r.categories).toEqual(['build', 'ci', 'db-migration']);
  expect(compareKnowledge(base, base, builtIn)).toEqual({ changes: [], categories: [] });
});

test('removed file counts only when the current rules categorize it', () => {
  const base: KnowledgeFiles = { 'docs/pr12-deploy-note.md': { category: 'deploy-doc', hash: '1' } };
  const rules = knowledgeRules({ knowledge: { exclude_regex: ['deploy-note'] } });
  expect(compareKnowledge(base, {}, rules).changes).toEqual([]);
  expect(compareKnowledge(base, {}, builtIn).changes).toHaveLength(1);
});

test('repo config knowledge.exclude_regex is validated', () => {
  const base = { commands: { test: 'npm test' } };
  expect(RepoConfig.safeParse(base).success).toBe(true);
  expect(RepoConfig.safeParse({ ...base, knowledge: { exclude_regex: ['('] } }).success).toBe(false);
  expect(RepoConfig.safeParse({ ...base, knowledge: { exclude_regex: Array.from({ length: 21 }, (_, i) => `x${i}`) } }).success).toBe(false);
  expect(RepoConfig.safeParse({ ...base, knowledge: { exclude_regex: ['deploy-note'] } }).success).toBe(true);
});

test('exclude_regex entries are at most 200 characters', () => {
  const base = { commands: { test: 'npm test' } };
  expect(RepoConfig.safeParse({ ...base, knowledge: { exclude_regex: ['a'.repeat(201)] } }).success).toBe(false);
  expect(RepoConfig.safeParse({ ...base, knowledge: { exclude_regex: ['a'.repeat(200)] } }).success).toBe(true);
});
const OLD_STYLE = (items = '', fw = 'v4.8') =>
  `<?xml version="1.0" encoding="utf-8"?>
<Project ToolsVersion="15.0" xmlns="http://schemas.microsoft.com/developer/msbuild/2003">
  <PropertyGroup><TargetFrameworkVersion>${fw}</TargetFrameworkVersion></PropertyGroup>
  <ItemGroup><Reference Include="System.Web" /></ItemGroup>
  <ItemGroup><Content Include="Default.aspx" /><Compile Include="Default.aspx.cs"><DependentUpon>Default.aspx</DependentUpon></Compile>${items}</ItemGroup>
  <!-- a comment -->
</Project>`;
const SDK_STYLE = (refs = '') => `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup><ItemGroup>${refs}</ItemGroup></Project>`;
const csprojHash = (sha: string, p = 'Web/Web.csproj') => fingerprintAt(dir, sha, builtIn)[p]!.hash;

test('D5: a .csproj that only gains pages keeps its fingerprint', () => {
  const { sha } = makeRepo(dir, { 'Web/Web.csproj': OLD_STYLE() });
  const a = csprojHash(sha);
  expect(a).toMatch(/^settings:[0-9a-f]{64}$/);
  const b = csprojHash(commit({ 'Web/Web.csproj': OLD_STYLE('<Content Include="Page2.aspx" />') }));
  const c = csprojHash(commit({ 'Web/Web.csproj': OLD_STYLE('<Compile Include="Page2.aspx.cs"><DependentUpon>Page2.aspx</DependentUpon></Compile>') }));
  const d = csprojHash(commit({ 'Web/Web.csproj': OLD_STYLE().replace('<!-- a comment -->', '') }));
  const e = csprojHash(commit({ 'Web/Web.csproj': OLD_STYLE().replace('</Project>', '<ItemGroup><Content Include="Page3.aspx" /></ItemGroup></Project>') }));
  expect([b, c, d, e]).toEqual([a, a, a, a]);
});

test('D5: a .csproj whose build settings change gets a new fingerprint', () => {
  const { sha } = makeRepo(dir, { 'Web/Web.csproj': OLD_STYLE() });
  expect(csprojHash(commit({ 'Web/Web.csproj': OLD_STYLE('', 'v4.8.1') }))).not.toBe(csprojHash(sha));
});

test('D5: an SDK-style .csproj that gains a PackageReference gets a new fingerprint', () => {
  const { sha } = makeRepo(dir, { 'App/App.csproj': SDK_STYLE() });
  const next = commit({ 'App/App.csproj': SDK_STYLE('<PackageReference Include="Newtonsoft.Json" Version="13.0.3" />') });
  expect(csprojHash(next, 'App/App.csproj')).not.toBe(csprojHash(sha, 'App/App.csproj'));
});

test('D5: a .csproj that is not XML is unparsed:<oid>, and the next valid version differs', () => {
  const { sha } = makeRepo(dir, { 'Web/Web.csproj': '<<<<<<< HEAD\n<Project>\n=======\n' });
  const oid = git(['rev-parse', `${sha}:Web/Web.csproj`], dir).out[0]!;
  expect(csprojHash(sha)).toBe(`unparsed:${oid}`);
  expect(csprojHash(commit({ 'Web/Web.csproj': OLD_STYLE() }))).toMatch(/^settings:/);
});

test('D5: a stored blob-id hash for a .csproj counts as drift; .vbproj follows the rule; packages.config and .sln keep the blob id', () => {
  const { sha } = makeRepo(dir, { 'Web/Web.csproj': OLD_STYLE(), 'Lib/Lib.vbproj': OLD_STYLE(), 'packages.config': '<packages />', 'App.sln': 'x' });
  const now = fingerprintAt(dir, sha, builtIn);
  const oid = (p: string) => git(['rev-parse', `${sha}:${p}`], dir).out[0]!;
  expect(now['Lib/Lib.vbproj']!.hash).toMatch(/^settings:/);
  expect(now['packages.config']!.hash).toBe(oid('packages.config'));
  expect(now['App.sln']!.hash).toBe(oid('App.sln'));
  const stored: KnowledgeFiles = { ...now, 'Web/Web.csproj': { category: 'build', hash: oid('Web/Web.csproj') } };
  expect(fingerprintHash(stored)).not.toBe(fingerprintHash(now));
});
