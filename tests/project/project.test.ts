import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { runMain } from '../../src/cli.js';
import { makeRepo } from '../helpers/repo.js';
import { discover, json, makeNodeRepo, tmp, validDraft, writeDraft } from '../helpers/project.js';
import { detectPreset } from '../../src/project/discover.js';
import { discoveryDir } from '../../src/project/profile.js';

let home: string;
let work: string;
let repo: string;
const saved = process.env.SHIPYARD_HOME;
beforeEach(() => {
  home = tmp('shipyard-pj-home-');
  work = tmp('shipyard-pj-work-');
  process.env.SHIPYARD_HOME = home;
  repo = makeNodeRepo(path.join(work, 'repo')).dir;
});
afterEach(() => {
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});

const init = async (draft: string, id = 'demo') =>
  json((await runMain(['init', '--project-id', id, '--draft', draft])).stdout);
const profilePath = (id = 'demo') => path.join(home, 'projects', id, 'project-profile.json');
const credUrl = () => 'https://' + ['usr', 'pwd'].join(':') + '@' + 'host.invalid/r.git';

test('T00a discover on a package.json repo picks preset node and asks questions', async () => {
  const r = await runMain(['discover', '--project-id', 'demo', '--repo-url', repo, '--branch', 'main']);
  expect(r.code).toBe(2);
  const o = json(r.stdout);
  expect(o).toMatchObject({ command: 'discover', status: 'NEED_USER', project_id: 'demo', preset: 'node' });
  expect(Array.isArray(o.questions)).toBe(true);
  expect(o.questions.length).toBeGreaterThan(0);
  const pd = path.join(home, 'projects', 'demo');
  expect(fs.existsSync(path.join(pd, 'discovery-src', 'package.json'))).toBe(true);
  const draft = JSON.parse(fs.readFileSync(path.join(pd, 'profile-draft.json'), 'utf8'));
  expect(draft).toMatchObject({ preset: 'node', platform: { kind: 'github', branch: 'main' }, status: 'DRAFT' });
  const disc = JSON.parse(fs.readFileSync(path.join(pd, 'discovery.json'), 'utf8'));
  expect(disc.head).toMatch(/^[0-9a-f]{40}$/);
});

test('T00c discover refuses a repo url with credentials and writes nothing', async () => {
  const o = json((await runMain(['discover', '--project-id', 'demo', '--repo-url', credUrl()])).stdout);
  expect(o.status).toBe('BLOCKED');
  expect(JSON.stringify(o)).not.toContain('pwd');
  expect(fs.existsSync(path.join(home, 'projects', 'demo', 'discovery-src'))).toBe(false);
});

test('T00f discover on an unreachable source is BLOCKED SOURCE_UNAVAILABLE', async () => {
  const o = json((await runMain(['discover', '--project-id', 'demo', '--repo-url', path.join(work, 'nope')])).stdout);
  expect(o.status).toBe('BLOCKED');
  expect(o.reasons[0]).toMatch(/^SOURCE_UNAVAILABLE/);
});

test('discover on a repo without package.json leaves the preset open and asks', async () => {
  const other = makeRepo(path.join(work, 'other'), { 'README.txt': 'x' });
  const o = await discover('other', other.dir);
  expect(o.status).toBe('NEED_USER');
  expect(o.preset).toBeNull();
  expect(o.questions.map((q: { key: string }) => q.key)).toContain('preset');
});

test('T01a init rejects a repo url with userinfo', async () => {
  const o = await init(writeDraft(work, validDraft(credUrl())));
  expect(o.status).toBe('BLOCKED');
  expect(o.reasons.join(' ')).toMatch(/password|secret/);
  expect(JSON.stringify(o)).not.toContain('pwd');
  expect(fs.existsSync(profilePath())).toBe(false);
});

test('T01b init rejects production:true', async () => {
  const d = validDraft(repo, {
    environments: [{ name: 'local', base_url: 'http://localhost:3000', production: true, data_class: 'synthetic' }],
  });
  const o = await init(writeDraft(work, d));
  expect(o.status).toBe('BLOCKED');
  expect(o.reasons.join(' ')).toMatch(/production/);
});

test('T01c init rejects a non-localhost base_url', async () => {
  const d = validDraft(repo, {
    environments: [{ name: 'local', base_url: 'http://10.0.0.5', production: false, data_class: 'synthetic' }],
  });
  const o = await init(writeDraft(work, d));
  expect(o.status).toBe('BLOCKED');
  expect(o.reasons.join(' ')).toMatch(/localhost/);
});

test('T01d init rejects an unknown preset', async () => {
  const o = await init(writeDraft(work, validDraft(repo, { preset: 'rails' })));
  expect(o.status).toBe('BLOCKED');
  expect(o.reasons.join(' ')).toMatch(/preset 'rails'/);
});

test('init collects every problem and rejects UNKNOWN markers', async () => {
  const d = validDraft(repo, {
    platform: { kind: 'github', repo_url: '', branch: '<UNKNOWN: delivery branch>' },
  });
  const o = await init(writeDraft(work, d));
  expect(o.status).toBe('BLOCKED');
  expect(o.reasons.join(' | ')).toMatch(/repo_url is required/);
  expect(o.reasons.join(' | ')).toMatch(/still unknown/);
});

test('init rejects a draft with a secret-like value', async () => {
  const d = validDraft(repo, { note: ['pass', 'word'].join('') + '=' + 'hunter22x' });
  const o = await init(writeDraft(work, d));
  expect(o.status).toBe('BLOCKED');
  expect(o.reasons.join(' ')).toMatch(/secret-like/);
  expect(JSON.stringify(o)).not.toContain('hunter22x');
});

test('init rejects an unreadable draft and bad project ids', async () => {
  const o = json((await runMain(['init', '--project-id', 'demo', '--draft', path.join(work, 'none.json')])).stdout);
  expect(o).toMatchObject({ status: 'ERROR', code: 'PROFILE_UNREADABLE' });
  const b = json((await runMain(['init', '--project-id', '../x', '--draft', 'd'])).stdout);
  expect(b).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
});

test('T01e valid init writes a DRAFT profile and needs approval (exit 2)', async () => {
  const r = await runMain(['init', '--project-id', 'demo', '--draft', writeDraft(work, validDraft(repo))]);
  expect(r.code).toBe(2);
  const o = json(r.stdout);
  expect(o.status).toBe('NEED_USER');
  expect(o.needs).toEqual(['shipyard-oss request approve-profile --project-id demo']);
  const p = JSON.parse(fs.readFileSync(profilePath(), 'utf8'));
  expect(p).toMatchObject({ project_id: 'demo', status: 'DRAFT', preset: 'node' });
  expect(p.approved_by).toBeUndefined();
});

test('re-init backs up the previous profile', async () => {
  const dp = writeDraft(work, validDraft(repo));
  await init(dp);
  await init(dp);
  const files = fs.readdirSync(path.join(home, 'projects', 'demo'));
  expect(files.some((f) => /^project-profile\.\d{14}\.bak\.json$/.test(f))).toBe(true);
});

test('T01g readiness on an unknown project is NEED_USER', async () => {
  const r = await runMain(['readiness', '--project-id', 'ghost']);
  expect(r.code).toBe(2);
  const o = json(r.stdout);
  expect(o.status).toBe('NEED_USER');
  expect(o.needs[0]).toMatch(/^READINESS_PROFILE: project not registered/);
});

test('readiness on a DRAFT profile needs approval', async () => {
  await init(writeDraft(work, validDraft(repo)));
  const o = json((await runMain(['readiness', '--project-id', 'demo'])).stdout);
  expect(o.status).toBe('NEED_USER');
  expect(o.needs).toContain('READINESS_PROFILE: profile not approved');
});

function approvedProfile(over: Record<string, unknown> = {}) {
  const pdir = path.join(home, 'projects', 'demo');
  fs.mkdirSync(pdir, { recursive: true });
  const p = { ...validDraft(repo), status: 'APPROVED', approved_by: 'Alice', approved_at: '2026-01-01T00:00:00Z', ...over };
  fs.writeFileSync(path.join(pdir, 'project-profile.json'), JSON.stringify(p));
}
const missingEnv = { environment_name: 'missing', evidence_max_age_hours: 72, require_browser_smoke: true };

test('T03r2 readiness in test mode passes with no runbook or knowledge', async () => {
  await discover('demo', repo);
  approvedProfile();
  const r = await runMain(['readiness', '--project-id', 'demo', '--mode', 'test']);
  expect(r.code).toBe(0);
  expect(json(r.stdout)).toMatchObject({ status: 'PASS', needs: [], blocked: [] });
});

test('readiness needs the testing environment to exist and not be production', async () => {
  await discover('demo', repo);
  approvedProfile({ testing: missingEnv });
  const o = json((await runMain(['readiness', '--project-id', 'demo', '--mode', 'test'])).stdout);
  expect(o.status).toBe('NEED_USER');
  expect(o.needs[0]).toMatch(/^READINESS_TEST_ENV:/);
});

test('prepare mode does not check the test environment', async () => {
  await discover('demo', repo);
  approvedProfile({ testing: missingEnv });
  const o = json((await runMain(['readiness', '--project-id', 'demo', '--mode', 'prepare'])).stdout);
  expect(o.status).toBe('PASS');
});

test('unknown mode is INVALID_ARGUMENT', async () => {
  const o = json((await runMain(['readiness', '--project-id', 'demo', '--mode', 'party'])).stdout);
  expect(o).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
});

test('readiness warns (not fails) when the test script has no junit reporter', async () => {
  const noJunit = makeNodeRepo(path.join(work, 'nj'), {
    'package.json': JSON.stringify({ name: 'x', scripts: { test: 'vitest run' } }),
  });
  await discover('demo', noJunit.dir);
  approvedProfile();
  const o = json((await runMain(['readiness', '--project-id', 'demo', '--mode', 'test'])).stdout);
  expect(o.status).toBe('PASS');
  expect(o.warnings).toEqual([expect.objectContaining({ code: 'JUNIT_REPORT_NOT_CONFIGURED' })]);
  expect(o.warnings[0].hint).toMatch(/JUnit/);
});

test('readiness blocks when shipyard.config.json is invalid', async () => {
  const bad = makeNodeRepo(path.join(work, 'bad'), { 'shipyard.config.json': '{ nope' });
  await discover('demo', bad.dir);
  approvedProfile();
  const o = json((await runMain(['readiness', '--project-id', 'demo', '--mode', 'test'])).stdout);
  expect(o.status).toBe('BLOCKED');
  expect(o.blocked[0]).toMatch(/^REPO_CONFIG_INVALID/);
});

// URLs are built at run time so no credential literal appears in source.
const tokenUrl = () => 'https://' + 'tok' + 'en1234567890' + '@' + 'host.invalid/r.git';
const sshPwUrl = () => 'ssh://' + ['git', 'pw9'].join(':') + '@' + 'host.invalid/r.git';
const sshUserUrl = () => 'ssh://' + 'git' + '@' + 'host.invalid/x.git';
const scpUrl = () => 'git' + '@' + 'host.invalid:o/r.git';

test.each([
  ['token-only https', tokenUrl, 'tok' + 'en1234567890'],
  ['ssh with password', sshPwUrl, 'pw9'],
])('init rejects %s and never echoes it', async (_n, mk, secret) => {
  const o = await init(writeDraft(work, validDraft(mk())));
  expect(o.status).toBe('BLOCKED');
  expect(o.reasons.join(' ')).toMatch(/credentials/);
  expect(JSON.stringify(o)).not.toContain(secret);
  expect(fs.existsSync(profilePath())).toBe(false);
});

test.each([
  ['token-only https', tokenUrl, 'tok' + 'en1234567890'],
  ['ssh with password', sshPwUrl, 'pw9'],
])('discover rejects %s and never echoes it', async (_n, mk, secret) => {
  const o = json((await runMain(['discover', '--project-id', 'demo', '--repo-url', mk()])).stdout);
  expect(o.status).toBe('BLOCKED');
  expect(JSON.stringify(o)).not.toContain(secret);
});

test.each([
  ['ssh user without password', sshUserUrl],
  ['scp-style', scpUrl],
])('init accepts %s', async (_n, mk) => {
  const o = await init(writeDraft(work, validDraft(mk())));
  expect(o.status).toBe('NEED_USER');
});

test('init rejects credentials in an environment base_url', async () => {
  const d = validDraft(repo, {
    environments: [
      { name: 'local', base_url: 'http://' + 'tok' + 'en1234567890' + '@localhost:3000', production: false, data_class: 'synthetic' },
    ],
  });
  const o = await init(writeDraft(work, d));
  expect(o.status).toBe('BLOCKED');
  expect(JSON.stringify(o)).not.toContain('tok' + 'en1234567890');
});

test('a failed re-discover keeps the existing discovery-src', async () => {
  await discover('demo', repo);
  const src = path.join(home, 'projects', 'demo', 'discovery-src');
  fs.writeFileSync(path.join(src, 'marker.txt'), 'keep');
  const o = json((await runMain(['discover', '--project-id', 'demo', '--repo-url', path.join(work, 'nope')])).stdout);
  expect(o.status).toBe('BLOCKED');
  expect(fs.readFileSync(path.join(src, 'marker.txt'), 'utf8')).toBe('keep');
  expect(fs.readdirSync(path.join(home, 'projects', 'demo')).filter((n) => n.endsWith('.new'))).toEqual([]);
});

test('a successful re-discover replaces discovery-src with a fresh clone', async () => {
  await discover('demo', repo);
  const src = path.join(home, 'projects', 'demo', 'discovery-src');
  fs.writeFileSync(path.join(src, 'marker.txt'), 'stale');
  const o = await discover('demo', repo);
  expect(o.status).toBe('NEED_USER');
  expect(fs.existsSync(path.join(src, 'marker.txt'))).toBe(false);
  expect(fs.existsSync(path.join(src, 'package.json'))).toBe(true);
});

test('a malformed package.json does not crash discover and readiness warns PACKAGE_JSON_UNREADABLE', async () => {
  const bad = makeNodeRepo(path.join(work, 'bad'), { 'package.json': '{ not json' });
  const d = await discover('demo', bad.dir);
  expect(d.status).toBe('NEED_USER');
  approvedProfile();
  const o = json((await runMain(['readiness', '--project-id', 'demo', '--mode', 'test'])).stdout);
  expect(o.status).toBe('PASS');
  expect(o.warnings).toEqual([expect.objectContaining({ code: 'PACKAGE_JSON_UNREADABLE' })]);
});

test('init lint failure and unreadable draft in zh-TW keep the code and give Chinese text', async () => {
  const d = validDraft(repo, {
    environments: [{ name: 'local', base_url: 'http://localhost:3000', production: true, data_class: 'synthetic' }],
  });
  const lint = json((await runMain(['init', '--project-id', 'demo', '--draft', writeDraft(work, d), '--lang', 'zh-TW'])).stdout);
  expect(lint.status).toBe('BLOCKED');
  expect(lint.reasons.join(' ')).toMatch(/[一-鿿]/);
  expect(lint.reasons.join(' ')).not.toMatch(/is a production target/);

  const missing = json((await runMain(['init', '--project-id', 'demo', '--draft', path.join(work, 'nope.json'), '--lang', 'zh-TW'])).stdout);
  expect(missing).toMatchObject({ status: 'ERROR', code: 'PROFILE_UNREADABLE' });
  expect(String(missing.error).startsWith('PROFILE_UNREADABLE: ')).toBe(true);
  expect(String(missing.error).slice('PROFILE_UNREADABLE: '.length)).toMatch(/[一-鿿]/);
});

test('readiness on an unknown project in zh-TW keeps the code and gives Chinese text', async () => {
  const o = json((await runMain(['readiness', '--project-id', 'ghost', '--lang', 'zh-TW'])).stdout);
  expect(o.status).toBe('NEED_USER');
  expect(o.needs[0].startsWith('READINESS_PROFILE: ')).toBe(true);
  expect(o.needs[0].slice('READINESS_PROFILE: '.length)).toMatch(/[一-鿿]/);
});

test('readiness warns about knowledge only for package and deploy modes', async () => {
  await discover('demo', repo);
  approvedProfile();
  const pkg = json((await runMain(['readiness', '--project-id', 'demo', '--mode', 'package'])).stdout);
  expect(pkg.status).toBe('PASS');
  expect(pkg.warnings).toEqual([expect.objectContaining({ code: 'KNOWLEDGE_NOT_CONFIRMED' })]);
  const test = json((await runMain(['readiness', '--project-id', 'demo', '--mode', 'test'])).stdout);
  expect(test.warnings).toEqual([]);
  await runMain(['knowledge-confirm', '--project-id', 'demo', '--approved-by', 'Alice']);
  expect(json((await runMain(['readiness', '--project-id', 'demo', '--mode', 'package'])).stdout).warnings).toEqual([]);
  fs.rmSync(path.join(home, 'projects', 'demo', 'knowledge.json'));
  const missing = json((await runMain(['readiness', '--project-id', 'demo', '--mode', 'deploy'])).stdout);
  expect(missing.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'KNOWLEDGE_MISSING' })]));
});
test('profile targets are optional and findTarget looks them up', async () => {
  const { ProjectProfile } = await import('../../src/project/profile.js');
  const { findTarget } = await import('../../src/deploy/runbook.js');
  const base = { ...validDraft(repo), repo_config_sha256: 'x' };
  const plain = ProjectProfile.parse(base);
  expect(plain.targets).toBeUndefined();
  expect(findTarget(plain, 'prod')).toBeNull();
  const p = ProjectProfile.parse({ ...base, targets: [{ target_id: 'prod', os: 'linux' }] });
  expect(findTarget(p, 'prod')?.os).toBe('linux');
  expect(findTarget(p, 'x')).toBeNull();
  expect(ProjectProfile.safeParse({ ...base, targets: [{ target_id: 'bad id', os: 'linux' }] }).success).toBe(false);
});

test.each([
  [['package.json', 'Web/Web.csproj'], 'node'],
  [['Web/Web.csproj', 'Web/Default.aspx'], 'dotnet-webforms'],
  [['App.sln', 'src/App/App.csproj'], 'dotnet'],
  [['lib/Lib.vbproj'], 'dotnet'],
  [['pyproject.toml', 'pkg/x.py'], 'python'],
  [['setup.py'], 'python'],
  [['sub/requirements.txt'], null],
  [['README.md'], null],
])('detectPreset(%j) is %s', (files, want) => {
  expect(detectPreset(files as string[])).toBe(want);
});

const csproj = (refs = '') =>
  `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup><ItemGroup>${refs}</ItemGroup></Project>`;
const LOGGER = '<PackageReference Include="JunitXml.TestLogger" Version="3.1.12" />';
const keys = (o: { questions: { key: string }[] }) => o.questions.map((q) => q.key);

test('discover on a .NET repo without the JUnit logger picks dotnet and asks about commands.test', async () => {
  const r = makeRepo(path.join(work, 'dn'), { 'App.sln': 'x', 'tests/App.Tests/App.Tests.csproj': csproj() });
  const o = await discover('demo', r.dir);
  expect(o.preset).toBe('dotnet');
  expect(keys(o)).toContain('commands.test');
});

test('discover on a .NET repo with the JUnit logger does not ask about commands.test', async () => {
  const r = makeRepo(path.join(work, 'dn2'), { 'App.sln': 'x', 'tests/App.Tests/App.Tests.csproj': csproj(LOGGER) });
  const o = await discover('demo', r.dir);
  expect(o.preset).toBe('dotnet');
  expect(keys(o)).not.toContain('commands.test');
});

test('discover on a WebForms repo picks dotnet-webforms and points at the example scripts', async () => {
  const r = makeRepo(path.join(work, 'wf'), { 'Web/Web.csproj': csproj(), 'Web/Default.aspx': '<%@ Page %>' });
  const o = await discover('demo', r.dir);
  expect(o.preset).toBe('dotnet-webforms');
  const q = o.questions.find((x: { key: string }) => x.key === 'tools.shipyard');
  expect(q?.question).toContain('presets/examples/dotnet-webforms');
});

test('readiness warns JUNIT_REPORT_NOT_CONFIGURED for dotnet without the logger, not with it', async () => {
  const bare = makeRepo(path.join(work, 'r1'), { 'App.sln': 'x', 'App.Tests/App.Tests.csproj': csproj() });
  await discover('demo', bare.dir);
  approvedProfile({ preset: 'dotnet' });
  const o = json((await runMain(['readiness', '--project-id', 'demo', '--mode', 'test'])).stdout);
  expect(o.warnings.map((w: { code: string }) => w.code)).toContain('JUNIT_REPORT_NOT_CONFIGURED');
  const good = makeRepo(path.join(work, 'r2'), { 'App.sln': 'x', 'App.Tests/App.Tests.csproj': csproj(LOGGER) });
  await discover('demo', good.dir);
  const p = json((await runMain(['readiness', '--project-id', 'demo', '--mode', 'test'])).stdout);
  expect(p.warnings.map((w: { code: string }) => w.code)).not.toContain('JUNIT_REPORT_NOT_CONFIGURED');
});

test('readiness warns PRESET_SCRIPTS_MISSING for dotnet-webforms until tools/shipyard holds the scripts', async () => {
  const bare = makeRepo(path.join(work, 's1'), { 'Web/Web.csproj': csproj(), 'Web/Default.aspx': 'x' });
  await discover('demo', bare.dir);
  approvedProfile({ preset: 'dotnet-webforms' });
  const o = json((await runMain(['readiness', '--project-id', 'demo', '--mode', 'test'])).stdout);
  expect(o.status).toBe('PASS');
  expect(o.warnings.map((w: { code: string }) => w.code)).toContain('PRESET_SCRIPTS_MISSING');
  const done = makeRepo(path.join(work, 's2'), {
    'Web/Web.csproj': csproj(),
    'Web/Default.aspx': 'x',
    'tools/shipyard/package.ps1': 'x',
    'tools/shipyard/test.ps1': 'x',
    'tools/shipyard/site.ps1': 'x',
  });
  await discover('demo', done.dir);
  const p = json((await runMain(['readiness', '--project-id', 'demo', '--mode', 'test'])).stdout);
  expect(p.warnings.map((w: { code: string }) => w.code)).not.toContain('PRESET_SCRIPTS_MISSING');
});

test('readiness in package mode still asks for test.ps1 and site.ps1, because a package run tests first', async () => {
  const r = makeRepo(path.join(work, 's3'), { 'Web/Web.csproj': csproj(), 'Web/Default.aspx': 'x', 'tools/shipyard/package.ps1': 'x' });
  await discover('demo', r.dir);
  approvedProfile({ preset: 'dotnet-webforms' });
  const o = json((await runMain(['readiness', '--project-id', 'demo', '--mode', 'package'])).stdout);
  const w = o.warnings.find((x: { code: string }) => x.code === 'PRESET_SCRIPTS_MISSING');
  expect(w?.hint).toContain('test.ps1');
  expect(w?.hint).toContain('site.ps1');
  expect(w?.hint).not.toContain('package.ps1');
});

test('readiness looks for the preset scripts in HEAD, not in the working tree of the clone', async () => {
  const r = makeRepo(path.join(work, 's4'), { 'Web/Web.csproj': csproj(), 'Web/Default.aspx': 'x' });
  await discover('demo', r.dir);
  approvedProfile({ preset: 'dotnet-webforms' });
  const tools = path.join(discoveryDir('demo'), 'tools', 'shipyard');
  fs.mkdirSync(tools, { recursive: true });
  for (const f of ['package.ps1', 'test.ps1', 'site.ps1']) fs.writeFileSync(path.join(tools, f), 'x');
  const o = json((await runMain(['readiness', '--project-id', 'demo', '--mode', 'test'])).stdout);
  expect(o.warnings.map((w: { code: string }) => w.code)).toContain('PRESET_SCRIPTS_MISSING');
});

test('discover reads JunitXml.TestLogger from Directory.Build.props', async () => {
  const r = makeRepo(path.join(work, 'dn3'), {
    'App.sln': 'x',
    'tests/App.Tests/App.Tests.csproj': csproj(),
    'Directory.Build.props': `<Project><ItemGroup>${LOGGER}</ItemGroup></Project>`,
  });
  const o = await discover('demo', r.dir);
  expect(keys(o)).not.toContain('commands.test');
});

test('discover keeps a WebForms folder with a root package.json on node', async () => {
  const r = makeRepo(path.join(work, 'nw'), { 'package.json': '{}', 'Web/Web.csproj': csproj(), 'Web/Default.aspx': 'x' });
  const o = await discover('demo', r.dir);
  expect(o.preset).toBe('node');
});
