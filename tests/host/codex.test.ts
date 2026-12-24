import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { runMain } from '../../src/cli.js';
import { hostFor } from '../../src/host/index.js';

let home: string;
const savedShipyard = process.env.SHIPYARD_HOME;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'sy-codex-'));
  process.env.SHIPYARD_HOME = path.join(home, 'sy-runtime');
});
afterEach(() => {
  if (savedShipyard === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = savedShipyard;
  fs.rmSync(home, { recursive: true, force: true });
});

const install = async (...extra: string[]) => {
  const r = await runMain(['install', '--host', 'codex', '--target-home', home, ...extra]);
  return { code: r.code, out: JSON.parse(r.stdout) as Record<string, any> };
};
const skill = () => path.join(home, '.agents', 'skills', 'shipyard-oss');

test('install --host codex copies the skill and roles, no agents', async () => {
  const { out } = await install();
  expect(out.status).toBe('PASS');
  expect(out.host).toBe('codex');
  expect(fs.readFileSync(path.join(skill(), 'SKILL.md'), 'utf8')).toContain('<!-- shipyard-oss -->');
  expect(fs.existsSync(path.join(skill(), 'roles', 'change-analyst.md'))).toBe(true);
  expect(out.agents).toEqual([]);
  expect(Array.isArray(out.agents_md) && out.agents_md.length > 0).toBe(true);
  expect(out.codex_config.length).toBeGreaterThan(0);
  expect(fs.existsSync(path.join(home, '.codex'))).toBe(false);
});

test('install --host codex --dry-run writes nothing', async () => {
  const { out } = await install('--dry-run');
  expect(out.status).toBe('PASS');
  expect(out.dry_run).toBe(true);
  expect(fs.existsSync(path.join(home, '.agents'))).toBe(false);
});

test('install --host codex refuses a foreign skill dir', async () => {
  fs.mkdirSync(skill(), { recursive: true });
  fs.writeFileSync(path.join(skill(), 'SKILL.md'), 'someone else');
  const { out } = await install();
  expect(out.status).toBe('BLOCKED');
  expect(out.reasons).toContain('INSTALL_CONFLICT');
});

test('codex checks', async () => {
  const codex = hostFor('codex');
  expect(codex.detected(home)).toBe(false);
  await install();
  expect(codex.detected(home)).toBe(true);
  const c = codex.checks(home);
  expect(c.find((x) => x.id === 'codex-install')?.status).toBe('PASS');
  expect(c.find((x) => x.id === 'codex-guardrail')?.status).toBe('WARN');
});

test('install --host vscode is INVALID_ARGUMENT', async () => {
  const r = await runMain(['install', '--host', 'vscode', '--target-home', home]);
  expect(JSON.parse(r.stdout).code).toBe('INVALID_ARGUMENT');
});

test('zh-TW agents_md lines are Chinese', async () => {
  const r = await runMain(['install', '--host', 'codex', '--target-home', home, '--lang', 'zh-TW']);
  const out = JSON.parse(r.stdout);
  expect(out.agents_md.length).toBeGreaterThan(0);
  for (const l of out.agents_md) expect(l).toMatch(/[\u4e00-\u9fff]/);
});
