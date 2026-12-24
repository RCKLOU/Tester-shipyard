import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { git } from '../../src/core/git.js';
import type { Run } from '../../src/core/run.js';
import { publishDocsMirror, publishProjectDoc } from '../../src/run/render.js';
import { makeNodeRepo, tmp } from '../helpers/project.js';

const RUN_ID = '20261208-101500-abc123';
let home: string;
let saved: string | undefined;

beforeEach(() => {
  saved = process.env.SHIPYARD_HOME;
  home = tmp('shipyard-home-');
  process.env.SHIPYARD_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
});

function makeRun(mirrorTo: string | undefined, prs: unknown[] = ['PR945']): Run {
  const dir = path.join(home, 'runs', 'demo', RUN_ID);
  fs.mkdirSync(path.join(dir, 'delivery'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'delivery', '01_change-summary.md'), '# summary\n');
  return {
    dir,
    task: { run_id: RUN_ID, project_id: 'demo', testing_scope: { prs, unmapped_commits: 0, commit_range: 'a..b' } },
    state: { status: 'RUNNING' },
    project: mirrorTo === undefined ? {} : { docs: { mirror_to: mirrorTo } },
  } as unknown as Run;
}

const DOC = 'delivery/01_change-summary.md';
const FOLDER = `20261208_PR945_${RUN_ID}`;
const excludeFile = (repo: string): string => path.join(repo, '.git', 'info', 'exclude');
const countLine = (file: string, line: string): number => fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l === line).length;

test('publishes to the project docs folder and returns the copied path', () => {
  const run = makeRun(undefined);
  const dest = publishProjectDoc(run, DOC);
  expect(dest).toBe(path.join(home, 'projects', 'demo', 'docs', FOLDER, '01_change-summary.md'));
  expect(fs.readFileSync(dest, 'utf8')).toBe('# summary\n');
});

test('a missing file publishes nothing', () => {
  expect(publishProjectDoc(makeRun(undefined), 'delivery/none.md')).toBe('');
});

test('folder label: none is CHG, four or more is first-last', () => {
  expect(publishProjectDoc(makeRun(undefined, []), DOC)).toContain(`20261208_CHG_${RUN_ID}`);
  expect(publishProjectDoc(makeRun(undefined, [1, 2, 3, 4]), DOC)).toContain(`20261208_PR1-PR4_${RUN_ID}`);
  expect(publishProjectDoc(makeRun(undefined, ['PR1', 'PR2']), DOC)).toContain(`20261208_PR1-PR2_${RUN_ID}`);
});

test('no mirror configured: nothing is mirrored', () => {
  expect(publishDocsMirror(makeRun(undefined), DOC)).toEqual({ copied: false, skip: 'no mirror configured' });
});

test('mirror outside any git repo copies without touching git', () => {
  const mirror = tmp('mirror-plain-');
  const run = makeRun(mirror);
  const dest = publishProjectDoc(run, DOC);
  expect(dest).not.toBe('');
  expect(fs.readFileSync(path.join(mirror, 'docs', 'shipyard-oss', FOLDER, '01_change-summary.md'), 'utf8')).toBe('# summary\n');
});

test('T06s: inside a work tree the exclude line is added once across two publishes', () => {
  const repo = tmp('mirror-repo-');
  makeNodeRepo(repo);
  const run = makeRun(repo);
  expect(publishDocsMirror(run, DOC)).toEqual({ copied: true });
  expect(publishDocsMirror(run, DOC)).toEqual({ copied: true });
  expect(countLine(excludeFile(repo), '/docs/shipyard-oss/')).toBe(1);
  expect(fs.existsSync(path.join(repo, 'docs', 'shipyard-oss', FOLDER, '01_change-summary.md'))).toBe(true);
  expect(git(['status', '--porcelain'], repo).out).toEqual([]);
});

test('T06t: still not ignored (tracked files there) is skipped and the run is unchanged', () => {
  const repo = tmp('mirror-tracked-');
  makeNodeRepo(repo, { [`docs/shipyard-oss/${FOLDER}/01_change-summary.md`]: 'tracked\n' });
  const run = makeRun(repo);
  const before = JSON.stringify(run.state);
  const r = publishDocsMirror(run, DOC);
  expect(r.copied).toBe(false);
  expect(r.skip).toContain('DOCS_MIRROR_NOT_IGNORED');
  expect(JSON.stringify(run.state)).toBe(before);
  expect(fs.readFileSync(path.join(repo, 'docs', 'shipyard-oss', FOLDER, '01_change-summary.md'), 'utf8')).toBe('tracked\n');
  expect(fs.readFileSync(path.join(run.dir, 'events.jsonl'), 'utf8')).toContain('docs-mirror');
});

test('tracked-files case: two publishes leave one exclude line and both are skipped', () => {
  const repo = tmp('mirror-tracked2-');
  makeNodeRepo(repo, { [`docs/shipyard-oss/${FOLDER}/01_change-summary.md`]: 'tracked\n' });
  const run = makeRun(repo);
  for (let i = 0; i < 2; i++) expect(publishDocsMirror(run, DOC).skip).toContain('DOCS_MIRROR_NOT_IGNORED');
  expect(countLine(excludeFile(repo), '/docs/shipyard-oss/')).toBe(1);
});

test('T06u: a relative mirror folder is skipped', () => {
  const r = publishDocsMirror(makeRun('relative/folder'), DOC);
  expect(r.copied).toBe(false);
  expect(r.skip).toContain('DOCS_MIRROR_NOT_ABSOLUTE');
});

test('the disposable clone is never a mirror', () => {
  const run = makeRun(undefined);
  const inClone = path.join(run.dir, 'source', 'sub');
  fs.mkdirSync(inClone, { recursive: true });
  const r = publishDocsMirror({ ...run, project: { docs: { mirror_to: inClone } } } as unknown as Run, DOC);
  expect(r.copied).toBe(false);
  expect(r.skip).toContain('DOCS_MIRROR_IN_CLONE');
  expect(fs.existsSync(path.join(inClone, 'docs'))).toBe(false);
});

test('a failure becomes a skip, not an exception', () => {
  const blocker = tmp('mirror-file-');
  const file = path.join(blocker, 'a-file');
  fs.writeFileSync(file, 'x');
  const r = publishDocsMirror(makeRun(path.join(file, 'child')), DOC);
  expect(r.copied).toBe(false);
  expect(r.skip).toBeTruthy();
});
