import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { git } from '../../src/core/git.js';
import { adapterFor, createAzureDevopsAdapter } from '../../src/platform/index.js';
import { azExec } from '../../src/platform/azure-devops.js';
import { addAzurePullRef, makeOrigin } from '../helpers/repo.js';
import { tmp } from '../helpers/project.js';

let work: string;
beforeEach(() => {
  work = tmp('shipyard-az-');
});
afterEach(() => {
  fs.rmSync(work, { recursive: true, force: true });
});

const az = createAzureDevopsAdapter();

function cloneOf(origin: string): string {
  const dir = path.join(work, 'clone');
  expect(git(['clone', '-q', origin, dir]).code).toBe(0);
  return dir;
}

test('Azure DevOps subject: merge and squash', () => {
  expect(az.parseMergeSubject('Merged PR 41: Add login', '')).toEqual({ pr: 41, title: 'Add login' });
  expect(az.parseMergeSubject('Merge pull request #4 from x', '')).toBeNull();
  expect(az.parseMergeSubject('Add x (#13)', '')).toBeNull();
  expect(adapterFor('azure-devops').kind).toBe('azure-devops');
});

test('Azure DevOps preview', () => {
  const { origin } = makeOrigin(work, [{ pr: 1, style: 'squash', files: { 'a.txt': 'a' } }]);
  addAzurePullRef(origin, 7, { 'feature.txt': 'f' });
  const merge = git(['rev-parse', 'refs/pull/7/merge'], origin).out[0];
  const second = git(['rev-parse', 'refs/pull/7/merge^2'], origin).out[0];
  const clone = cloneOf(origin);
  expect(az.fetchPreview(clone, 7, 'main')).toEqual({ sha: merge, headSha: second, mergeRef: 'refs/pull/7/merge' });
  expect(git(['for-each-ref', 'refs/pull/7/head'], origin).out).toEqual([]);
  expect(az.fetchPreview(clone, 99, 'main')).toEqual({ error: 'PR_REF_UNAVAILABLE' });
});

test('Azure DevOps details mapping', async () => {
  const row = {
    pullRequestId: 5,
    title: 'T',
    status: 'completed',
    description: 'D',
    targetRefName: 'refs/heads/main',
    closedDate: '2026-01-02T00:00:00Z',
  };
  const calls: { cmd: string; args: string[] }[] = [];
  const mk = (j: object, code = 0) =>
    createAzureDevopsAdapter((cmd, args) => {
      calls.push({ cmd, args });
      return { code, stdout: JSON.stringify(j) };
    });
  expect(await mk(row).fetchPrDetails(5, work)).toEqual({
    pr: 5,
    title: 'T',
    state: 'completed',
    body: 'D',
    base: 'main',
    merged_at: '2026-01-02T00:00:00Z',
    source: 'az',
  });
  expect(calls[0]).toEqual({ cmd: 'az', args: ['repos', 'pr', 'show', '--id', '5', '--output', 'json'] });
  expect(await mk({ ...row, status: 'active' }).fetchPrDetails(5, work)).toMatchObject({ merged_at: null });
  const { description: _d, ...noDesc } = row;
  expect(await mk(noDesc).fetchPrDetails(5, work)).toMatchObject({ body: '' });
  expect(await mk(row, 1).fetchPrDetails(5, work)).toEqual({ unavailable: 'PLATFORM_CLI_UNAVAILABLE' });
});

test('az runs through cmd.exe on win32 and directly elsewhere', () => {
  const seen: { cmd: string; args: string[] }[] = [];
  const stub = (cmd: string, args: string[]) => {
    seen.push({ cmd, args });
    return { code: 0, stdout: '' };
  };
  const args = ['repos', 'pr', 'show', '--id', '7', '--output', 'json'];
  azExec(stub, 'win32')('az', args);
  azExec(stub, 'linux')('az', args);
  azExec(stub, 'win32')('git', ['status']);
  expect(seen).toEqual([
    { cmd: 'cmd.exe', args: ['/d', '/s', '/c', 'az', ...args] },
    { cmd: 'az', args },
    { cmd: 'git', args: ['status'] },
  ]);
});
