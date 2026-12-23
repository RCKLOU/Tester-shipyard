import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { RunbookStep, TargetOs } from '../../src/deploy/runbook.js';
import { quotePs, quoteSh, renderMigrationBatch, renderSection, renderVerifyPackage, scriptExt, toFileText } from '../../src/deploy/scripts.js';
import { tmp } from '../helpers/project.js';

const WIN = process.platform === 'win32';
const NATIVE: TargetOs = WIN ? 'windows' : 'linux';
const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const step = (id: string, action: string, run?: string): RunbookStep => ({
  id,
  action,
  ...(run === undefined ? {} : { run }),
  expected: `expected ${id}`,
  stop_if: `stop ${id}`,
});
const noBatches = { 'day-before': null, before: null, after: null, rollback: null };
const VARS = { sha: 'abc123', package_path: 'package', migrations: { ...noBatches, before: `30_migrations-before${scriptExt('linux')}` } };

let root: string;
beforeEach(() => {
  root = tmp('shipyard-scripts-');
  fs.mkdirSync(path.join(root, 'scripts'));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** Writes a script into `<root>/scripts/` and runs it from `cwd` (default: the root itself is never the cwd). */
function execScript(target: TargetOs, name: string, text: string, input = '', cwd = os.tmpdir()): { code: number; out: string } {
  const file = path.join(root, 'scripts', name + scriptExt(target));
  fs.writeFileSync(file, toFileText(target, text));
  const r =
    target === 'windows'
      ? spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { input, encoding: 'utf8', cwd, windowsHide: true })
      : spawnSync('bash', [file], { input, encoding: 'utf8', cwd });
  return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
}

describe('text', () => {
  test('scriptExt follows the target os', () => {
    expect(scriptExt('windows')).toBe('.ps1');
    expect(scriptExt('linux')).toBe('.sh');
    expect(scriptExt('macos')).toBe('.sh');
  });

  test('.sh starts with the bash header and uses LF', () => {
    const text = renderSection('linux', 'deploy', [step('d1', 'deploy')], VARS, 'en');
    expect(text.startsWith('#!/usr/bin/env bash\nset -euo pipefail')).toBe(true);
    const buf = toFileText('linux', text);
    expect(buf[0]).toBe('#'.charCodeAt(0));
    expect(buf.includes('\r\n')).toBe(false);
  });

  test('.ps1 has a BOM, CRLF and ErrorActionPreference Stop', () => {
    const text = renderSection('windows', 'deploy', [step('d1', 'deploy')], VARS, 'en');
    expect(text).toContain("$ErrorActionPreference = 'Stop'");
    const buf = toFileText('windows', text);
    expect([...buf.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(buf.includes('\r\n')).toBe(true);
    expect(buf.toString('utf8').replace(/\r\n/g, '').includes('\n')).toBe(false);
  });

  test('{{sha}} and {{package_path}} are substituted', () => {
    for (const target of ['linux', 'windows'] as const) {
      const text = renderSection(target, 'deploy', [step('d1', 'deploy', 'tool {{sha}} {{package_path}}')], VARS, 'en');
      expect(text).not.toContain('{{sha}}');
      expect(text).not.toContain('{{package_path}}');
      expect(text).toContain("tool 'abc123' 'package'");
    }
  });

  test('{{migrations}} renders the batch for the step timing', () => {
    const sh = renderSection('linux', 'deploy', [step('migrations-before', 'run migrations', '{{migrations}}')], VARS, 'en');
    expect(sh).toContain(`bash "$ROOT"/'scripts/30_migrations-before.sh'`);
    const ps = renderSection('windows', 'deploy', [step('migrations-before', 'run migrations', '{{migrations}}')], { ...VARS, migrations: { ...noBatches, before: '30_migrations-before.ps1' } }, 'en');
    expect(ps).toContain(`& (Join-Path $Root 'scripts\\30_migrations-before.ps1')`);
  });

  test('a {{migrations}} step without a matching batch says so and runs nothing', () => {
    const sh = renderSection('linux', 'deploy', [step('migrations-after', 'run migrations', '{{migrations}}')], VARS, 'en');
    expect(sh).not.toContain('{{migrations}}');
    expect(sh).not.toContain('scripts/');
    expect(sh).toContain('No migration files for this timing');
  });

  test('a step id outside migrations-* using {{migrations}} throws RUNBOOK_MIGRATION_STEP_ID', () => {
    for (const target of ['linux', 'windows'] as const) {
      expect(() => renderSection(target, 'deploy', [step('apply', 'apply', '{{migrations}}')], VARS, 'en')).toThrow('RUNBOOK_MIGRATION_STEP_ID');
    }
  });

  test('an unknown {{name}} in a run line throws RUNBOOK_VARIABLE_UNKNOWN', () => {
    for (const target of ['linux', 'windows'] as const) {
      for (const run of ['tool {{pakage_path}}', 'open {{site_url}}', 'x {{package-path}}']) {
        expect(() => renderSection(target, 'deploy', [step('d1', 'deploy', run)], VARS, 'en')).toThrow('RUNBOOK_VARIABLE_UNKNOWN');
      }
    }
  });

  test('bash: a quoted "{{file}}" still renders as one quoted "$f"', () => {
    const text = renderMigrationBatch('linux', 'before', [{ name: 'a.sql', sha256: sha('a') }], 'sqltool -i "{{file}}" --again {{file}}', 'en');
    expect(text).toContain('sqltool -i "$f" --again "$f"');
    expect(text).not.toContain('""$f""');
  });

  test('bash: sha_of hashes stdin, so odd file names cannot change the printed digest', () => {
    const text = renderVerifyPackage('linux', [{ path: 'package/a', sha256: sha('a') }], 'en');
    expect(text).toContain('sha256sum < "$1"');
    expect(text).toContain('shasum -a 256 < "$1"');
  });

  test('quoteSh and quotePs produce single-quoted literals', () => {
    expect(quoteSh("It's")).toBe(`'It'\\''s'`);
    expect(quotePs("It's")).toBe(`'It''s'`);
    expect(quotePs('a’b')).toBe(`'a’’b'`);
  });
});

describe('snapshots', () => {
  const steps = [
    step('b1', `It's $HOME \`x\` "y"`, 'copy-site {{package_path}} --tag {{sha}}'),
    step('migrations-before', 'Run the before migrations', '{{migrations}}'),
    step('note', 'Look at the home page'),
  ];
  const files = [
    { path: 'package/index.html', sha256: sha('a') },
    { path: 'migrations/before/01_a.sql', sha256: sha('b') },
  ];
  const batch = [
    { name: '01_a.sql', sha256: sha('a') },
    { name: '02_b.sql', sha256: sha('b') },
  ];
  for (const target of ['linux', 'windows'] as const) {
    const vars = { ...VARS, migrations: { ...noBatches, before: `30_migrations-before${scriptExt(target)}` } };
    test(`renderSection ${target}`, () => {
      expect(renderSection(target, 'deploy', steps, vars, 'en')).toMatchSnapshot();
      expect(renderSection(target, 'backup', steps.slice(0, 1), vars, 'zh-TW')).toMatchSnapshot();
    });
    test(`renderVerifyPackage ${target}`, () => {
      expect(renderVerifyPackage(target, files, 'en')).toMatchSnapshot();
    });
    test(`renderMigrationBatch ${target}`, () => {
      expect(renderMigrationBatch(target, 'before', batch, 'sqltool --file {{file}}', 'en')).toMatchSnapshot();
      expect(renderMigrationBatch(target, 'rollback', batch, 'sqltool --file {{file}}', 'zh-TW')).toMatchSnapshot();
    });
  }
});

// Each test below runs the renderer for the host OS: windows (.ps1 via powershell) here, linux (.sh via bash) on POSIX hosts.
describe('native execution', () => {
  test('quote helpers print a hostile corpus back unchanged in the native shell', () => {
    // `; echo pwned > pwned.txt` stands in for a destructive payload: if it ever ran, the canary file would appear.
    const corpus = ["'", '"', '`', '$(id)', '${HOME}', '; echo pwned > pwned.txt', 'a\nb', '%PATH%', 'x’y', '$env:PATH'];
    const text = WIN
      ? ["$ErrorActionPreference = 'Stop'", '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8', ...corpus.map((s) => `[Console]::Out.Write(${quotePs(s)} + '|END|')`)].join('\n')
      : ['#!/usr/bin/env bash', 'set -euo pipefail', ...corpus.map((s) => `printf '%s|END|' ${quoteSh(s)}`)].join('\n');
    const r = execScript(NATIVE, 'corpus', text, '', root);
    expect(r.code).toBe(0);
    expect(r.out.replace(/\r\n/g, '\n')).toBe(corpus.map((s) => `${s}|END|`).join(''));
    expect(fs.existsSync(path.join(root, 'pwned.txt'))).toBe(false);
  });

  test('a section prints step text literally, runs run lines with substituted values and stops at a failing step', () => {
    const steps = [
      step('s1', `It's $HOME \`x\` "y"`),
      step('s2', 'print sha', `node -e "console.log('SHA=' + process.argv[1] + ' PKG=' + process.argv[2])" {{sha}} {{package_path}}`),
      step('s3', 'fail here', 'node -e "process.exit(3)"'),
      step('s4', 'never printed', 'node -e "console.log(42)"'),
    ];
    const r = execScript(NATIVE, '40_deploy', renderSection(NATIVE, 'deploy', steps, VARS, 'en'));
    expect(r.code).toBe(3);
    expect(r.out).toContain(`Step 1: It's $HOME \`x\` "y"`);
    expect(r.out).toContain('Expected: expected s1');
    expect(r.out).toContain('Stop if: stop s1');
    expect(r.out).toContain('SHA=abc123 PKG=package');
    expect(r.out).toContain('Step 3: fail here');
    expect(r.out).not.toContain('never printed');
    expect(r.out).not.toContain('42');
  });

  test('run lines start in the delivery root, not the caller cwd', () => {
    fs.writeFileSync(path.join(root, 'marker.txt'), 'here');
    const r = execScript(NATIVE, '40_deploy', renderSection(NATIVE, 'deploy', [step('s1', 'look', `node -e "process.exit(require('fs').existsSync('marker.txt') ? 0 : 5)"`)], VARS, 'en'));
    expect(r.code).toBe(0);
  });

  test('zh-TW text reaches the console as UTF-8', () => {
    const r = execScript(NATIVE, '10_backup', renderSection(NATIVE, 'backup', [step('s1', '備份網站資料夾')], VARS, 'zh-TW'));
    expect(r.code).toBe(0);
    expect(r.out).toContain('備份網站資料夾');
    expect(r.out).toContain('步驟 1');
  });

  test('the package check exits 1 and names the first mismatching or missing file', () => {
    fs.mkdirSync(path.join(root, 'package'));
    fs.writeFileSync(path.join(root, 'package', 'a.txt'), 'alpha');
    fs.writeFileSync(path.join(root, 'package', 'b.txt'), 'beta');
    const good = [
      { path: 'package/a.txt', sha256: sha('alpha') },
      { path: 'package/b.txt', sha256: sha('beta') },
    ];
    expect(execScript(NATIVE, '00_verify-package', renderVerifyPackage(NATIVE, good, 'en')).code).toBe(0);

    const bad = execScript(NATIVE, '00_verify-package', renderVerifyPackage(NATIVE, [good[0]!, { path: 'package/b.txt', sha256: sha('other') }], 'en'));
    expect(bad.code).toBe(1);
    expect(bad.out).toContain('package/b.txt');
    expect(bad.out).not.toContain('package/a.txt');

    const missing = execScript(NATIVE, '00_verify-package', renderVerifyPackage(NATIVE, [...good, { path: 'package/c.txt', sha256: sha('c') }], 'en'));
    expect(missing.code).toBe(1);
    expect(missing.out).toContain('package/c.txt');
  });

  test('the package check exits 1 and names a file under package/ that is not on the list', () => {
    fs.mkdirSync(path.join(root, 'package', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(root, 'package', 'a.txt'), 'alpha');
    const good = [{ path: 'package/a.txt', sha256: sha('alpha') }];
    expect(execScript(NATIVE, '00_verify-package', renderVerifyPackage(NATIVE, good, 'en')).code).toBe(0);
    fs.writeFileSync(path.join(root, 'package', 'sub', 'extra.txt'), 'x');
    const r = execScript(NATIVE, '00_verify-package', renderVerifyPackage(NATIVE, good, 'en'));
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('package/sub/extra.txt');
  });

  describe('migration batch', () => {
    const FAKE = [
      "const fs = require('fs');",
      'const f = process.argv[2];',
      "console.log('ARGS=' + JSON.stringify(process.argv.slice(2)));",
      "process.exit(fs.readFileSync(f, 'utf8').includes('FAIL') ? 1 : 0);",
    ].join('\n');
    const CMD = 'node fake-migrate.js {{file}}';
    const dir = (): string => path.join(root, 'migrations', 'before');
    const log = (name: string): string => path.join(root, 'logs', `before-${name}.log`);
    const lastLine = (file: string): string => fs.readFileSync(file, 'utf8').trimEnd().split(/\r?\n/).pop()!;
    const put = (contents: Record<string, string>): { name: string; sha256: string }[] =>
      Object.entries(contents).map(([name, body]) => {
        fs.writeFileSync(path.join(dir(), name), body);
        return { name, sha256: sha(body) };
      });

    beforeEach(() => {
      fs.mkdirSync(dir(), { recursive: true });
      fs.writeFileSync(path.join(root, 'fake-migrate.js'), FAKE);
    });

    test('stops at the first failure, then a rerun skips passed files and runs the rest', () => {
      const first = put({ 'a.sql': 'select 1;', 'b.sql': 'FAIL here', 'c.sql': 'select 3;' });
      const r1 = execScript(NATIVE, '30_migrations-before', renderMigrationBatch(NATIVE, 'before', first, CMD, 'en'), 'YES\n');
      expect(r1.code).not.toBe(0);
      for (const f of first) expect(r1.out).toContain(`${f.name}  ${f.sha256}`);
      expect(lastLine(log('a.sql'))).toBe(`PASS ${first[0]!.sha256}`);
      expect(lastLine(log('b.sql'))).toBe('FAIL 1');
      expect(fs.existsSync(log('c.sql'))).toBe(false);
      const aLog = fs.readFileSync(log('a.sql'));

      const second = put({ 'a.sql': 'select 1;', 'b.sql': 'select 2;', 'c.sql': 'select 3;' });
      const r2 = execScript(NATIVE, '30_migrations-before', renderMigrationBatch(NATIVE, 'before', second, CMD, 'en'), 'YES\n');
      expect(r2.code).toBe(0);
      expect(r2.out.split(/\r?\n/)).toContain('SKIP a.sql');
      expect(fs.readFileSync(log('a.sql')).equals(aLog)).toBe(true);
      expect(lastLine(log('b.sql'))).toBe(`PASS ${second[1]!.sha256}`);
      expect(lastLine(log('c.sql'))).toBe(`PASS ${second[2]!.sha256}`);
    });

    test('any answer other than YES cancels and writes no log', () => {
      const files = put({ 'a.sql': 'select 1;' });
      const r = execScript(NATIVE, '30_migrations-before', renderMigrationBatch(NATIVE, 'before', files, CMD, 'en'), 'no\n');
      expect(r.code).not.toBe(0);
      expect(fs.existsSync(path.join(root, 'logs')) ? fs.readdirSync(path.join(root, 'logs')) : []).toEqual([]);
    });

    test('the rollback batch wants ROLLBACK, not YES', () => {
      fs.mkdirSync(path.join(root, 'migrations', 'rollback'), { recursive: true });
      fs.writeFileSync(path.join(root, 'migrations', 'rollback', 'r.sql'), 'undo');
      const files = [{ name: 'r.sql', sha256: sha('undo') }];
      const text = renderMigrationBatch(NATIVE, 'rollback', files, CMD, 'en');
      expect(execScript(NATIVE, '91_migrations-rollback', text, 'YES\n').code).not.toBe(0);
      expect(fs.existsSync(path.join(root, 'logs', 'rollback-r.sql.log'))).toBe(false);
      expect(execScript(NATIVE, '91_migrations-rollback', text, 'ROLLBACK\n').code).toBe(0);
      expect(lastLine(path.join(root, 'logs', 'rollback-r.sql.log'))).toBe(`PASS ${sha('undo')}`);
    });

    test('a hostile file name reaches the command as one literal argument', () => {
      const name = WIN ? 'x;id.sql' : 'x$(id).sql';
      const files = put({ [name]: 'select 1;' });
      const r = execScript(NATIVE, '30_migrations-before', renderMigrationBatch(NATIVE, 'before', files, CMD, 'en'), 'YES\n');
      expect(r.code).toBe(0);
      const args = JSON.parse(/ARGS=(.*)/.exec(r.out)![1]!) as string[];
      expect(args).toHaveLength(1);
      expect(path.basename(args[0]!)).toBe(name);
      expect(lastLine(log(name))).toBe(`PASS ${files[0]!.sha256}`);
    });

    test.runIf(WIN)('a PowerShell error (Write-Error) fails the file and stops the batch', () => {
      const files = put({ 'a.sql': 'select 1;', 'b.sql': 'select 2;' });
      const r = execScript('windows', '30_migrations-before', renderMigrationBatch('windows', 'before', files, "Write-Error ('migration failed ' + $f)", 'en'), 'YES\n');
      expect(r.code).toBe(1);
      expect(lastLine(log('a.sql'))).toBe('FAIL 1');
      expect(fs.readFileSync(log('a.sql'), 'utf8')).toContain('migration failed');
      expect(fs.existsSync(log('b.sql'))).toBe(false);

      // A rerun does not skip it: the log does not end with PASS.
      const again = execScript('windows', '30_migrations-before', renderMigrationBatch('windows', 'before', files, "Write-Error ('migration failed ' + $f)", 'en'), 'YES\n');
      expect(again.out.split(/\r?\n/)).not.toContain('SKIP a.sql');
    });

    test('native stderr with exit 0 is logged but still PASSes', () => {
      const files = put({ 'a.sql': 'select 1;' });
      const cmd = `node -e "console.error('just a warning')" {{file}}`;
      const r = execScript(NATIVE, '30_migrations-before', renderMigrationBatch(NATIVE, 'before', files, cmd, 'en'), 'YES\n');
      expect(r.code).toBe(0);
      expect(fs.readFileSync(log('a.sql'), 'utf8')).toContain('just a warning');
      expect(lastLine(log('a.sql'))).toBe(`PASS ${files[0]!.sha256}`);
    });

    test('a section step that calls a batch stops with the batch exit code', () => {
      const files = put({ 'a.sql': 'select 1;' });
      const batchName = `30_migrations-before${scriptExt(NATIVE)}`;
      fs.writeFileSync(path.join(root, 'scripts', batchName), toFileText(NATIVE, renderMigrationBatch(NATIVE, 'before', files, CMD, 'en')));
      const steps = [step('migrations-before', 'run the before migrations', '{{migrations}}'), step('after', 'never printed')];
      const vars = { ...VARS, migrations: { ...noBatches, before: batchName } };
      const r = execScript(NATIVE, '40_deploy', renderSection(NATIVE, 'deploy', steps, vars, 'en'), 'no\n');
      expect(r.code).toBe(1);
      expect(r.out).toContain('Cancelled. Nothing was run.');
      expect(r.out).toContain('Step 1 failed. Exit code: 1');
      expect(r.out).not.toContain('never printed');
      expect(fs.existsSync(log('a.sql'))).toBe(false);
    });

    test('a file changed after packaging stops the batch before anything runs', () => {
      const files = put({ 'a.sql': 'select 1;' });
      fs.writeFileSync(path.join(dir(), 'a.sql'), 'select 99;');
      const r = execScript(NATIVE, '30_migrations-before', renderMigrationBatch(NATIVE, 'before', files, CMD, 'en'), 'YES\n');
      expect(r.code).not.toBe(0);
      expect(r.out).toContain('a.sql');
      expect(fs.existsSync(log('a.sql'))).toBe(false);
    });
  });
});

test.runIf(!WIN)('the linux renderer runs under bash on POSIX hosts', () => {
  const r = execScript('linux', '40_deploy', renderSection('linux', 'deploy', [step('s1', 'hello')], VARS, 'en'));
  expect(r.code).toBe(0);
});

test.runIf(WIN)('the windows renderer runs under powershell on Windows hosts', () => {
  const r = execScript('windows', '40_deploy', renderSection('windows', 'deploy', [step('s1', 'hello')], VARS, 'en'));
  expect(r.code).toBe(0);
});
