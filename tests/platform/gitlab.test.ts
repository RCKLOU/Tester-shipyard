import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { git } from '../../src/core/git.js';
import { adapterFor, createGitlabAdapter } from '../../src/platform/index.js';
import { addMergeRequestRef, makeOrigin } from '../helpers/repo.js';
import { tmp } from '../helpers/project.js';

let work: string;
beforeEach(() => {
  work = tmp('shipyard-gl-');
});
afterEach(() => {
  fs.rmSync(work, { recursive: true, force: true });
});

const gl = createGitlabAdapter();

function cloneOf(origin: string): string {
  const dir = path.join(work, 'clone');
  expect(git(['clone', '-q', origin, dir]).code).toBe(0);
  return dir;
}

test('GitLab merge subject finds !n in the body', () => {
  expect(gl.parseMergeSubject("Merge branch 'feat' into 'main'", 'Add login\n\nSee merge request group/proj!12')).toEqual({
    pr: 12,
    title: 'Add login',
  });
  expect(adapterFor('gitlab').kind).toBe('gitlab');
});

test('GitLab custom squash with %{reference} is recognised', () => {
  expect(gl.parseMergeSubject('Add login', 'See merge request group/proj!13')).toEqual({ pr: 13, title: 'Add login' });
});

test('GitLab default squash is not recognised', () => {
  expect(gl.parseMergeSubject('Add login', '')).toBeNull();
  expect(gl.parseMergeSubject('Merged PR 5: x', '')).toBeNull();
});

test('GitLab preview is a two-parent merge on the branch tip', () => {
  const { origin } = makeOrigin(work, [{ pr: 1, style: 'squash', files: { 'a.txt': 'a' } }]);
  addMergeRequestRef(origin, 3, { 'b.txt': 'b' });
  expect(git(['for-each-ref', 'refs/pull'], origin).out).toEqual([]);
  const clone = cloneOf(origin);
  const r = gl.fetchPreview(clone, 3, 'main');
  if ('error' in r) throw new Error(r.error);
  const mrHead = git(['rev-parse', 'refs/merge-requests/3/head'], origin).out[0];
  const tip = git(['rev-parse', 'origin/main'], clone).out[0];
  expect(r.headSha).toBe(mrHead);
  expect(r.mergeRef).toBe('refs/shipyard/pr/3/merge');
  expect(git(['rev-list', '--parents', '-n', '1', r.sha], clone).out[0]).toBe(`${r.sha} ${tip} ${mrHead}`);
  expect(git(['rev-parse', 'refs/shipyard/pr/3/merge'], clone).out[0]).toBe(r.sha);
});

test('GitLab preview sha is the same on a second call', () => {
  const { origin } = makeOrigin(work, [{ pr: 1, style: 'squash', files: { 'a.txt': 'a' } }]);
  addMergeRequestRef(origin, 3, { 'b.txt': 'b' });
  const clone = cloneOf(origin);
  const first = gl.fetchPreview(clone, 3, 'main');
  const second = gl.fetchPreview(clone, 3, 'main');
  expect(first).not.toHaveProperty('error');
  expect(second).toEqual(first);
});

test('GitLab conflict leaves source untouched', () => {
  const { origin } = makeOrigin(work, [
    { pr: 1, style: 'squash', files: { 'a.txt': 'base\n' } },
    { pr: 2, style: 'squash', files: { 'a.txt': 'main side\n' } },
  ]);
  addMergeRequestRef(origin, 4, { 'a.txt': 'mr side\n' }, 0);
  const clone = cloneOf(origin);
  const headBefore = git(['rev-parse', 'HEAD'], clone).out;
  const indexBefore = git(['ls-files', '--stage'], clone).out;
  const statusBefore = git(['status', '--porcelain'], clone).out;
  expect(gl.fetchPreview(clone, 4, 'main')).toEqual({ error: 'PR_REF_UNAVAILABLE' });
  // The MR head was fetched, so the failure came from merge-tree and not from the fetch.
  expect(git(['rev-parse', '--verify', 'refs/shipyard/pr/4/head'], clone).code).toBe(0);
  expect(git(['rev-parse', 'HEAD'], clone).out).toEqual(headBefore);
  expect(git(['ls-files', '--stage'], clone).out).toEqual(indexBefore);
  expect(git(['status', '--porcelain'], clone).out).toEqual(statusBefore);
  expect(git(['for-each-ref', 'refs/shipyard/pr/4/merge'], clone).out).toEqual([]);
});

test('GitLab missing MR ref', () => {
  const { origin } = makeOrigin(work, [{ pr: 1, style: 'squash', files: { 'a.txt': 'a' } }]);
  expect(gl.fetchPreview(cloneOf(origin), 99, 'main')).toEqual({ error: 'PR_REF_UNAVAILABLE' });
});

test('GitLab previewRef and cli', () => {
  expect(gl.previewRef(3)).toBe('refs/merge-requests/3/head');
  expect(gl.cli).toEqual({ source: 'glab', unavailable: 'PLATFORM_CLI_UNAVAILABLE', needsKey: 'analyze.needsGlab' });
});

test('GitLab details mapping', async () => {
  const json = '{"iid":8,"title":"T","state":"merged","description":null,"target_branch":"main","merged_at":"2026-01-02T00:00:00Z"}';
  const calls: Array<[string, string[]]> = [];
  const adapter = createGitlabAdapter(async (cmd, args) => {
    calls.push([cmd, args]);
    return { code: 0, stdout: json };
  });
  expect(await adapter.fetchPrDetails(8, work)).toEqual({
    pr: 8,
    title: 'T',
    state: 'merged',
    body: '',
    base: 'main',
    merged_at: '2026-01-02T00:00:00Z',
    source: 'glab',
  });
  expect(calls).toEqual([['glab', ['mr', 'view', '8', '-F', 'json']]]);
  const failing = createGitlabAdapter(async () => ({ code: 1, stdout: '' }));
  expect(await failing.fetchPrDetails(8, work)).toEqual({ unavailable: 'PLATFORM_CLI_UNAVAILABLE' });
});
