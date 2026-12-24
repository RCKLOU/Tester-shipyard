import path from 'node:path';
import { expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { forbiddenFile, loadForbidden } from '../tools/forbidden.js';

const ROOT = path.resolve(import.meta.dirname, '..');
// The names of the tool this one was ported from and the site it came from; none may appear outside the reference folders.
// The list is a local file (tools/forbidden.ts), so the names are never published with this test.
const FORBIDDEN = loadForbidden();
const SKIP = /^(legacy|docs\/specs|docs\/plans|node_modules|\.git|dist)\//;

const nameTest = FORBIDDEN ? test : test.skip;
const nameTitle = FORBIDDEN
  ? 'no tracked file outside legacy/ and docs/ reference folders names the original organization'
  : `no tracked file names the original organization (skipped: no list at ${forbiddenFile()})`;
nameTest(nameTitle, () => {
  if (!FORBIDDEN) return;
  const ls = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8' });
  expect(ls.status, ls.stderr).toBe(0);
  const files = ls.stdout.split('\0').filter((f) => f !== '' && !SKIP.test(f) && fs.existsSync(path.join(ROOT, f)));
  expect(files.length).toBeGreaterThan(50);
  const hits: string[] = [];
  for (const f of files) {
    const buf = fs.readFileSync(path.join(ROOT, f));
    if (buf.includes(0)) continue; // binary
    const text = buf.toString('utf8');
    if (FORBIDDEN.test(text) || FORBIDDEN.test(f)) hits.push(f);
  }
  expect(hits).toEqual([]);
});

// Lines matching any of these in src/ (outside src/i18n) are hard-coded message text.
// A literal that starts with `${...}` or `CODE: ${...}` is a code plus dynamic text, not prose.
const NOT_CODE_TEMPLATE = /(?!\$\{|[A-Z0-9_]+: \$\{|profile\.\$\{)/.source;
// A bare code ('SESSION_MISSING') or a command name ('verify-package') is not prose.
const NOT_BARE_TOKEN = /(?![A-Z0-9_]+['`]|[a-z][a-z0-9-]*['`])/.source;
const rx = (...parts: Array<RegExp | string>) => new RegExp(parts.map((p) => (typeof p === 'string' ? p : p.source)).join(''));
// A `reason:` property set to a literal `CODE: text` (the old G2 form) is prose with a code glued on.
const REASON_PROP = /\breason:\s*[`'][A-Z0-9_]+: [A-Za-z$]/;
const MESSAGE_PATTERNS: RegExp[] = [
  rx(/\bfail\(\s*'[A-Z0-9_]+'\s*,\s*['`]/, NOT_CODE_TEMPLATE),
  rx(/\.(reasons|notes|notices)\.push\(\s*['`]/, NOT_CODE_TEMPLATE),
  rx(/\breasons\.push\(\s*['`]/, NOT_CODE_TEMPLATE),
  rx(/\b(next|note|error)\s*:\s*['`]/, NOT_BARE_TOKEN, /[A-Za-z]/),
  rx(/\bblocked\([^,()]*,\s*['`]/, NOT_BARE_TOKEN),
  rx(/\bstop\(\s*'[A-Z_]+'\s*,\s*\[\s*['`]/, NOT_CODE_TEMPLATE),
  rx(/\b(need|block)\.push\(\s*['`]/, NOT_CODE_TEMPLATE),
  rx(/\bneed:\s*\[\s*['`]/, NOT_CODE_TEMPLATE),
  /\bhint:\s*['`][A-Za-z]/,
  REASON_PROP,
  /\bset(RunState|PhaseStatus)\([^)]*,\s*['`][A-Za-z][^'`]*\s[^'`]*['`]/,
];
// Literals that are not prose. Each entry: 'file:line-text-fragment' -> reason.
const MESSAGE_EXCEPTIONS: Record<string, string> = {
  'risk=${risk} depth=${depth}': 'machine-readable key=value detail, not prose',
  'environment=${t.environment_name}': 'machine-readable key=value detail, not prose',
};

function listTs(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listTs(p));
    else if (e.name.endsWith('.ts')) out.push(p);
  }
  return out;
}

test('the reason: pattern catches the old G2 form and not a reason() call', () => {
  expect(REASON_PROP.test("return { ok: false, reason: `ENVIRONMENT_INVALID: ${i.environment} is a production environment` };")).toBe(true);
  expect(REASON_PROP.test("return { ok: false, reason: `ENVIRONMENT_NOT_LOCAL: the base_url of ${x} is not on localhost` };")).toBe(true);
  expect(REASON_PROP.test("return { ok: false, reason: reason('ENVIRONMENT_INVALID', 'env.g2Missing', p) };")).toBe(false);
});

test('no hard-coded message text outside src/i18n', () => {
  const src = path.join(ROOT, 'src');
  const hits: string[] = [];
  for (const f of listTs(src)) {
    const rel = path.relative(ROOT, f).split(path.sep).join('/');
    if (rel.startsWith('src/i18n/')) continue;
    fs.readFileSync(f, 'utf8').split(/\r?\n/).forEach((line, i) => {
      if (!MESSAGE_PATTERNS.some((re) => re.test(line))) return;
      if (Object.keys(MESSAGE_EXCEPTIONS).some((k) => line.includes(k))) return;
      hits.push(`${rel}:${i + 1}: ${line.trim()}`);
    });
  }
  expect(hits).toEqual([]);
});
