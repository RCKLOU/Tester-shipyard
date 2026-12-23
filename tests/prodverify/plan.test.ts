import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { autoCases, pageIndex, validateCases } from '../../src/prodverify/plan.js';
import { renderProdSteps } from '../../src/prodverify/steps-doc.js';
import { prodRun } from '../helpers/prodverify.js';
import { tmp } from '../helpers/project.js';

let home: string;
let work: string;
const saved = process.env.SHIPYARD_HOME;
beforeEach(() => {
  home = tmp('shipyard-pvp-home-');
  work = tmp('shipyard-pvp-work-');
  process.env.SHIPYARD_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const CFG = { prod_verify: { page_extensions: ['.aspx'], web_root: 'web' } };
const FILES = { 'web/Orders/List.aspx': 'x', 'web/Orders/Edit.aspx': 'x', 'web/a.txt': 'x', 'other/Skip.aspx': 'x' };

test('pageIndex lists pages under web_root with / and sorted, ignoring other extensions and .git', async () => {
  const s = await prodRun(home, work, { files: FILES, config: CFG, prs: { PR101: {} } });
  const src = path.join(s.dir, 'source');
  expect(pageIndex(src, 'web', ['.aspx'])).toEqual(['Orders/Edit.aspx', 'Orders/List.aspx']);
  expect(pageIndex(src, '', ['.aspx'])).toContain('web/Orders/List.aspx');
  expect(pageIndex(src, '', ['.aspx']).some((p) => p.startsWith('.git/'))).toBe(false);
  expect(pageIndex(src, 'web', [])).toEqual([]);
});

test('autoCases: unique acceptance page becomes goto + expect-path with the checklist item', async () => {
  const s = await prodRun(home, work, { files: FILES, config: CFG, prs: { PR101: { rows: [['clerk', 'List.aspx', 'open', 'rows shown', 'no']] } } });
  const idx = pageIndex(path.join(s.dir, 'source'), 'web', ['.aspx']);
  const r = autoCases(s.run, idx);
  expect(r.manual).toEqual([]);
  expect(r.cases).toHaveLength(1);
  expect(r.cases[0]).toMatchObject({ id: 'PV101-1', pr: 'PR101', role: 'clerk', item: 'PR101-smoke', expected: 'rows shown' });
  expect(r.cases[0]!.steps.map((x) => x.action)).toEqual(['goto', 'expect-path']);
  expect(r.cases[0]!.steps[0]!.url).toBe('Orders/List.aspx');
});

test('autoCases: writes row, ambiguous leaf, post_deploy and changed pages', async () => {
  const files = { ...FILES, 'web/Other/List.aspx': 'x' };
  const s = await prodRun(home, work, {
    files,
    config: CFG,
    prs: {
      PR101: {
        rows: [
          ['clerk', 'Edit.aspx', 'save', 'saved', 'yes'],
          ['clerk', 'List.aspx', 'open', 'rows', 'no'],
        ],
        postDeploy: 'open Orders/Edit.aspx',
        files: ['web/Orders/Edit.aspx', 'web/a.txt'],
      },
    },
  });
  const idx = pageIndex(path.join(s.dir, 'source'), 'web', ['.aspx']);
  const r = autoCases(s.run, idx);
  expect(r.manual.map((m) => m.why).sort()).toEqual(['PAGE_NOT_UNIQUE', 'WRITES_DATA']);
  expect(r.cases.map((c) => [c.steps[0]!.url, c.item])).toEqual([['Orders/Edit.aspx', '']]);
});

test('autoCases: over the limit and no page', async () => {
  const many: Record<string, string> = {};
  for (let i = 1; i <= 11; i += 1) many[`web/P${i}.aspx`] = 'x';
  const s = await prodRun(home, work, { files: many, config: CFG, prs: { PR101: { files: Object.keys(many) }, PR102: {} } });
  const idx = pageIndex(path.join(s.dir, 'source'), 'web', ['.aspx']);
  const r = autoCases(s.run, idx);
  expect(r.cases.filter((c) => c.pr === 'PR101')).toHaveLength(10);
  expect(r.manual.filter((m) => m.pr === 'PR101').map((m) => m.why)).toEqual(['OVER_LIMIT']);
  expect(r.manual.filter((m) => m.pr === 'PR102').map((m) => m.why)).toEqual(['NO_PAGE']);
});

test('validateCases reports each rule with the case id', async () => {
  const s = await prodRun(home, work, { files: FILES, config: CFG, prs: { PR101: { rows: [['clerk', 'List.aspx', 'open', 'rows', 'no']] }, PR102: {} } });
  const idx = pageIndex(path.join(s.dir, 'source'), 'web', ['.aspx']);
  const g = { action: 'goto', url: 'Orders/List.aspx' };
  const e = { action: 'expect-path', expect: 'x' };
  const ok = { id: 'A', pr: 'PR101', role: 'clerk', item: '', steps: [g, e] };
  expect(validateCases(s.run, idx, [ok])).toEqual([]);
  expect(validateCases(s.run, idx, { cases: [ok] })).toEqual([]);
  const bad = (id: string, steps: object[], over: object = {}) => ({ ...ok, id, steps, ...over });
  const issues = validateCases(s.run, idx, [
    bad('B1', [g, { action: 'click', selector: '#a' }, e]),
    bad('B2', [g]),
    bad('B3', [g, { action: 'expect-dialog' }]),
    bad('B4', [g, { action: 'expect-text', selector: 'a\nb', expect: 'x' }]),
    bad('B5', [{ action: 'goto', url: '/x' }, e]),
    bad('B6', [{ action: 'goto', url: 'Nope.aspx' }, e]),
    bad('B7', [{ action: 'goto', url: 'Orders/Edit.aspx' }, e]),
    bad('B8', [g, e], { pr: 'PR999' }),
  ]);
  const has = (id: string, code: string) => issues.some((l) => l.startsWith(`${id}:`) && l.includes(code));
  expect(has('B1', 'READ_ONLY')).toBe(true);
  expect(has('B2', 'NO_ASSERTION')).toBe(true);
  expect(has('B3', 'DIALOG_NEEDS_TEXT')).toBe(true);
  expect(has('B4', 'VALUE_TOO_LONG')).toBe(true);
  expect(has('B5', 'PROD_GOTO_INVALID')).toBe(true);
  expect(has('B6', 'PAGE_NOT_FOUND')).toBe(true);
  expect(has('B7', 'PAGE_NOT_IN_PR')).toBe(true);
  expect(has('B8', 'NOT_IN_SCOPE')).toBe(true);
});

test('validateCases: item must be empty, <pr>-smoke or <pr>-smoke-<n> (ITEM_INVALID)', async () => {
  const s = await prodRun(home, work, { files: FILES, config: CFG, prs: { PR101: { rows: [['clerk', 'List.aspx', 'open', 'rows', 'no']] }, PR102: {} } });
  const idx = pageIndex(path.join(s.dir, 'source'), 'web', ['.aspx']);
  const steps = [{ action: 'goto', url: 'Orders/List.aspx' }, { action: 'expect-path', expect: 'x' }];
  const c = (id: string, item: string, pr = 'PR101') => ({ id, pr, role: 'clerk', item, steps });
  const issues = validateCases(s.run, idx, [
    c('I1', ''),
    c('I2', 'PR101-smoke'),
    c('I3', 'PR101-smoke-2'),
    c('X1', 'PR102-smoke'),
    c('X2', 'version-identity'),
    c('X3', 'PR101-smoke-x'),
    c('X4', 'PR101-smoke-'),
  ]);
  const bad = (id: string) => issues.some((l) => l.startsWith(`${id}:`) && l.includes('ITEM_INVALID'));
  expect(['I1', 'I2', 'I3'].filter(bad)).toEqual([]);
  expect(['X1', 'X2', 'X3', 'X4'].filter(bad)).toEqual(['X1', 'X2', 'X3', 'X4']);
});

test('B1 autoCases: a second acceptance row on the same page is listed for a person, not dropped', async () => {
  const rows = [
    ['clerk', 'List.aspx', 'open', 'rows shown', 'no'],
    ['manager', 'List.aspx', 'open', 'totals shown', 'no'],
  ];
  const s = await prodRun(home, work, { files: FILES, config: CFG, prs: { PR101: { rows } } });
  const idx = pageIndex(path.join(s.dir, 'source'), 'web', ['.aspx']);
  const r = autoCases(s.run, idx);
  expect(r.cases).toHaveLength(1);
  expect(r.cases[0]).toMatchObject({ item: 'PR101-smoke-1', expected: 'rows shown' });
  expect(r.manual).toEqual([{ pr: 'PR101', role: 'manager', page: 'List.aspx', expected: 'totals shown', why: 'PAGE_REPEATED' }]);
});

test('B2 renderProdSteps: both locales name the third-party frame limit; PAGE_REPEATED is explained', () => {
  const input = {
    runId: 'r1', url: 'https://app.example.test/', loginOrigins: [], cases: [],
    manual: [{ pr: 'PR101', role: 'manager', page: 'List.aspx', expected: 'x', why: 'PAGE_REPEATED' }],
  };
  const en = renderProdSteps({ ...input, locale: 'en' });
  expect(en).toContain('reCAPTCHA');
  expect(en).toContain('PAGE_REPEATED: Another acceptance item already checks this page');
  const zh = renderProdSteps({ ...input, locale: 'zh-TW' });
  expect(zh).toContain('reCAPTCHA');
  expect(zh).toMatch(/PAGE_REPEATED: \S/);
});
