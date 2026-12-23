import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { runMain } from '../../src/cli.js';
import { doctorChecks } from '../../src/commands/doctor.js';
import { hostChecks } from '../../src/host/claude.js';

let home: string;
const savedShipyard = process.env.SHIPYARD_HOME;
const ROLES = ['change-analyst', 'delivery-engineer', 'assurance-reviewer'];

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'sy-host-'));
  process.env.SHIPYARD_HOME = path.join(home, 'sy-runtime');
});
afterEach(() => {
  if (savedShipyard === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = savedShipyard;
  fs.rmSync(home, { recursive: true, force: true });
});

const install = async (...extra: string[]) => {
  const r = await runMain(['install', '--host', 'claude', '--target-home', home, ...extra]);
  return { code: r.code, out: JSON.parse(r.stdout) as Record<string, any> };
};

test('install creates 1 skill dir and 3 agent files', async () => {
  const { code, out } = await install();
  expect(code).toBe(0);
  expect(out.status).toBe('PASS');
  const skill = path.join(home, '.claude', 'skills', 'shipyard-oss');
  expect(fs.readFileSync(path.join(skill, 'SKILL.md'), 'utf8')).toContain('name: shipyard-oss');
  expect(fs.existsSync(path.join(skill, 'references', 'workflows.md'))).toBe(true);
  expect(fs.existsSync(path.join(skill, 'references', 'security.md'))).toBe(true);
  expect(fs.existsSync(path.join(skill, 'references', 'platforms.md'))).toBe(true);
  const agents = fs.readdirSync(path.join(home, '.claude', 'agents')).sort();
  expect(agents).toEqual(ROLES.map((r) => `shipyard-oss-${r}.md`).sort());
  for (const r of ROLES) {
    const text = fs.readFileSync(path.join(home, '.claude', 'agents', `shipyard-oss-${r}.md`), 'utf8');
    expect(text).toContain(`name: shipyard-oss-${r}`);
    expect(text).toContain('tools: Read, Grep, Glob');
    expect(text).toContain('<!-- shipyard-oss -->');
  }
  const deny: string[] = out.suggested_permissions_deny;
  expect(deny.some((d) => d.startsWith('Read('))).toBe(false);
  expect(deny).toContain('Bash(git push:*)');
  expect(deny).toContain('Bash(shipyard-oss approve:*)');
  const root = path.join(home, 'sy-runtime').replace(/\\/g, '/');
  expect(deny).toContain(`Write(${root}/requests/**)`);
  expect(deny).toContain(`Edit(${root}/runs/*/*/approvals/**)`);
});

test('install again over its own files succeeds', async () => {
  await install();
  expect((await install()).code).toBe(0);
});

test('a foreign agent file without the marker is INSTALL_CONFLICT', async () => {
  const dir = path.join(home, '.claude', 'agents');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'shipyard-oss-change-analyst.md');
  fs.writeFileSync(f, 'mine\n');
  const { code, out } = await install();
  expect(code).toBe(3);
  expect(out.status).toBe('BLOCKED');
  expect(out.reasons).toContain('INSTALL_CONFLICT');
  expect(fs.readFileSync(f, 'utf8')).toBe('mine\n');
  expect(fs.existsSync(path.join(home, '.claude', 'skills', 'shipyard-oss'))).toBe(false);
});

test('a foreign skill dir without the marker is INSTALL_CONFLICT', async () => {
  const dir = path.join(home, '.claude', 'skills', 'shipyard-oss');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), 'other skill\n');
  const { out } = await install();
  expect(out.reasons).toContain('INSTALL_CONFLICT');
});

test('--dry-run writes nothing', async () => {
  const { code, out } = await install('--dry-run');
  expect(code).toBe(0);
  expect(out.dry_run).toBe(true);
  expect(fs.existsSync(path.join(home, '.claude'))).toBe(false);
});

test('settings.json stays byte-identical', async () => {
  const f = path.join(home, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const bytes = Buffer.from('{ "a":1,\r\n "permissions": {"allow": []} }');
  fs.writeFileSync(f, bytes);
  await install();
  expect(fs.readFileSync(f).equals(bytes)).toBe(true);
});

test('unsupported host is INVALID_ARGUMENT', async () => {
  const r = await runMain(['install', '--host', 'cursor', '--target-home', home]);
  expect(JSON.parse(r.stdout).code).toBe('INVALID_ARGUMENT');
});

test('hostChecks WARNs (not FAIL) when settings.json is missing or has no deny list', () => {
  const missing = hostChecks('claude', home);
  expect(missing.every((c) => c.status === 'WARN' || c.status === 'PASS')).toBe(true);
  expect(missing.some((c) => c.status === 'WARN')).toBe(true);
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{"permissions":{"allow":[]}}');
  const noDeny = hostChecks('claude', home).find((c) => c.id === 'claude-permissions-deny');
  expect(noDeny?.status).toBe('WARN');
});

test('hostChecks WARNs on bypass mode and PASSes with a deny list', () => {
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  const f = path.join(home, '.claude', 'settings.json');
  fs.writeFileSync(f, JSON.stringify({ permissions: { deny: ['Bash(git push:*)'], defaultMode: 'bypassPermissions' } }));
  const c = hostChecks('claude', home);
  expect(c.find((x) => x.id === 'claude-permissions-deny')?.status).toBe('PASS');
  expect(c.find((x) => x.id === 'claude-bypass-mode')?.status).toBe('WARN');
  fs.writeFileSync(f, JSON.stringify({ permissions: { deny: ['x'] } }));
  expect(hostChecks('claude', home).every((x) => x.status === 'PASS' || x.id === 'claude-install')).toBe(true);
});

test('hostChecks reports install state', async () => {
  expect(hostChecks('claude', home).find((c) => c.id === 'claude-install')?.status).toBe('WARN');
  await install();
  expect(hostChecks('claude', home).find((c) => c.id === 'claude-install')?.status).toBe('PASS');
});

test('doctor never reports FAIL for host checks', () => {
  const host = doctorChecks().filter((c) => c.id.startsWith('claude-'));
  expect(host.length).toBeGreaterThan(0);
  expect(host.some((c) => (c.status as string) === 'FAIL')).toBe(false);
});
