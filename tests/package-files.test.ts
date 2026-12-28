import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { expect, test } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '..');
const built = fs.existsSync(path.join(ROOT, 'dist', 'cli.js'));

(built ? test : test.skip)(
  built ? 'npm pack ships the CLI, the README and the templates, and no source, tests or docs' : 'npm pack contents (skipped: run npm run build first)',
  () => {
    const r = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: ROOT, encoding: 'utf8', shell: process.platform === 'win32' });
    expect(r.status, r.stderr).toBe(0);
    const files: string[] = JSON.parse(r.stdout)[0].files.map((f: { path: string }) => f.path.split(path.sep).join('/'));
    for (const f of ['dist/cli.js', 'README.md', 'LICENSE', 'package.json', 'templates/pr/gitlab.md']) expect(files).toContain(f);
    expect(files.filter((f) => /^(src|tests|legacy|docs|examples|tools|\.github)\//.test(f))).toEqual([]);
  },
  60000,
);

// npm publish shows the first README.* that its glob returns, in no fixed order; a second one at the root can win.
test('the root holds one README, so the npm page shows the English one', () => {
  expect(fs.readdirSync(ROOT).filter((f) => /^readme(\..*)?$/i.test(f))).toEqual(['README.md']);
});

test('package.json points at the public repository and builds before publish', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  expect(pkg.name).toBe('shipyard-oss');
  expect(pkg.repository).toEqual({ type: 'git', url: 'git+https://github.com/RCKLOU/Tester-shipyard.git' });
  expect(pkg.homepage).toBe('https://github.com/RCKLOU/Tester-shipyard#readme');
  expect(pkg.bugs).toEqual({ url: 'https://github.com/RCKLOU/Tester-shipyard/issues' });
  // The integrity manifest is not made by tsc; without this step the package ships without it.
  expect(pkg.scripts.prepublishOnly).toBe('npm run build && node dist/cli.js integrity --write-manifest');
  // Keeps the package public if it ever moves under a scope (scoped packages are private by default).
  expect(pkg.publishConfig).toEqual({ access: 'public' });
  expect(pkg.keywords).toEqual(['delivery', 'pull-request', 'release', 'claude-code', 'codex', 'cli']);
});
