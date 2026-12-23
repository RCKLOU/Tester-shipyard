import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { runMain } from '../../src/cli.js';
import { checkIntegrity, listFiles, writeManifest } from '../../src/commands/integrity.js';
import { sha256Text } from '../../src/core/hash.js';
import { json, tmp } from '../helpers/project.js';

let root: string;
beforeEach(() => {
  root = tmp('shipyard-int-');
  put('dist/cli.js', 'console.log(1);\n');
  put('skill/SKILL.md', 'skill\n');
  put('roles/a.md', 'role\n');
  put('templates/pr/t.md', 'tpl\n');
  put('presets/node.json', '{}\n');
  put('src/not-covered.ts', 'x\n');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function put(rel: string, text: string): void {
  const p = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
}
const manifestFile = () => path.join(root, 'dist', 'manifest.json');

test('the file set covers dist skill roles templates presets, sorted, and skips dot paths, node_modules and the manifest', () => {
  put('dist/manifest.json', '{}');
  put('skill/.hidden/x.md', 'x');
  put('skill/references/.DS_Store', 'x');
  put('presets/node_modules/p.json', 'x');
  expect(listFiles(root)).toEqual(['dist/cli.js', 'presets/node.json', 'roles/a.md', 'skill/SKILL.md', 'templates/pr/t.md']);
});

test('write-manifest records name, version, time and a sha256 per file; check then passes', () => {
  const n = writeManifest(root);
  expect(n).toBe(5);
  const m = JSON.parse(fs.readFileSync(manifestFile(), 'utf8'));
  expect(m).toMatchObject({ name: 'shipyard-oss', version: 'shipyard-oss/0.1.0' });
  expect(m.generated_at).toMatch(/^\d{4}-\d\d-\d\dT.*Z$/);
  expect(m.files['skill/SKILL.md']).toBe(sha256Text('skill\n'));
  expect(checkIntegrity(root)).toEqual({ ok: true, checked: 5, problems: [] });
});

test('a missing manifest is a problem', () => {
  expect(checkIntegrity(root)).toEqual({ ok: false, checked: 0, problems: ['manifest.json missing'] });
});

test('a modified, missing and unlisted file are each named', () => {
  writeManifest(root);
  put('roles/a.md', 'changed\n');
  fs.rmSync(path.join(root, 'presets', 'node.json'));
  put('templates/pr/new.md', 'new\n');
  const r = checkIntegrity(root);
  expect(r.ok).toBe(false);
  expect(r.problems).toEqual(['missing: presets/node.json', 'modified: roles/a.md', 'unlisted: templates/pr/new.md']);
});

test('a manifest of another version is a problem', () => {
  writeManifest(root);
  const m = JSON.parse(fs.readFileSync(manifestFile(), 'utf8'));
  fs.writeFileSync(manifestFile(), JSON.stringify({ ...m, version: 'shipyard-oss/0.0.1' }));
  expect(checkIntegrity(root).problems).toEqual(['manifest version shipyard-oss/0.0.1 != script version shipyard-oss/0.1.0']);
});

test('the integrity command: write-manifest answers DONE, the plain call answers PASS', async () => {
  const w = json((await runMain(['integrity', '--write-manifest'])).stdout);
  expect(w).toMatchObject({ command: 'integrity', status: 'DONE' });
  expect(w.written).toBeGreaterThan(0);
  const r = await runMain(['integrity']);
  expect(r.code).toBe(0);
  expect(json(r.stdout)).toMatchObject({ command: 'integrity', status: 'PASS', checked: w.written, problems: [] });
});
