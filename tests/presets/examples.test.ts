import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { findSecrets } from '../../src/core/redact.js';

const root = path.join(import.meta.dirname, '..', '..', 'presets');
const examples = path.join(root, 'examples');
const scriptsDir = path.join(examples, 'dotnet-webforms', 'tools', 'shipyard');
const SCRIPTS = ['msbuild.ps1', 'package.ps1', 'test.ps1', 'site.ps1'];

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

test('every script the dotnet-webforms preset calls is in the example folder', () => {
  const preset = fs.readFileSync(path.join(root, 'dotnet-webforms.json'), 'utf8');
  const called = [...preset.matchAll(/tools\/shipyard\/([\w-]+\.ps1)/g)].map((m) => m[1]!);
  expect(new Set(called)).toEqual(new Set(['test.ps1', 'package.ps1', 'site.ps1']));
  for (const f of called) expect(fs.existsSync(path.join(scriptsDir, f))).toBe(true);
});

test.each(SCRIPTS)('%s stops on the first error', (name) => {
  expect(fs.readFileSync(path.join(scriptsDir, name), 'utf8')).toContain("$ErrorActionPreference = 'Stop'");
});

test('no file under presets/examples holds a secret', () => {
  for (const f of walk(examples)) expect(findSecrets(fs.readFileSync(f, 'utf8')), f).toEqual([]);
});

test.skipIf(process.platform !== 'win32').each(SCRIPTS)('%s parses as PowerShell', (name) => {
  const file = path.join(scriptsDir, name).replace(/'/g, "''");
  const cmd = `$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${file}',[ref]$null,[ref]$e); if ($e.Count) { $e | ForEach-Object { $_.Message }; exit 1 }`;
  const r = spawnSync('powershell', ['-NoProfile', '-Command', cmd], { encoding: 'utf8', windowsHide: true });
  expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
});
