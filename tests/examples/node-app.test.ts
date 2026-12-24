import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { expect, test } from 'vitest';
import { detectPreset } from '../../src/project/discover.js';
import { loadRepoConfig, PrFieldsConfig } from '../../src/project/profile.js';
import { parseDeploymentSection } from '../../src/analyze/pr-fields.js';

const EXAMPLE = path.resolve(import.meta.dirname, '../../examples/node-app');

function filesOf(dir: string, base = dir): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? filesOf(p, base) : [path.relative(base, p).split(path.sep).join('/')];
  });
}

/** A temp copy of the example, committed in its own git repository like a user's clone would be. */
function clone(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-app-'));
  fs.cpSync(EXAMPLE, dir, { recursive: true });
  for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'x']]) {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
  }
  return dir;
}

test('the example is detected as a node project', () => {
  expect(detectPreset(filesOf(EXAMPLE))).toBe('node');
});

test('the example shipyard.config.json is valid and starts the site with node serve.js', () => {
  const { config } = loadRepoConfig(clone());
  expect(config.preset).toBe('node');
  expect(config.commands.start_site).toBe('node serve.js');
});

test('the example test script passes and writes a JUnit report with two cases', () => {
  const dir = clone();
  const r = spawnSync(process.execPath, ['test.js'], { cwd: dir, encoding: 'utf8', timeout: 20000 });
  expect(r.status, r.stdout + r.stderr).toBe(0);
  const xml = fs.readFileSync(path.join(dir, 'reports', 'junit.xml'), 'utf8');
  expect(xml).toContain('tests="2"');
  expect(xml).toContain('failures="0"');
});

test('the example PR description passes the deployment-field check', () => {
  const body = fs.readFileSync(path.join(EXAMPLE, 'pr-example.md'), 'utf8');
  expect(parseDeploymentSection(body, PrFieldsConfig.parse({})).issues).toEqual([]);
});
