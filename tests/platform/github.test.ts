import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { runCommand } from '../../src/core/exec.js';
import { git, gitInvocation } from '../../src/core/git.js';
import { adapterFor, createGithubAdapter } from '../../src/platform/index.js';
import { addPullRef, makeOrigin } from '../helpers/repo.js';
import { tmp } from '../helpers/project.js';

let work: string;
beforeEach(() => {
  work = tmp('shipyard-gh-');
});
afterEach(() => {
  fs.rmSync(work, { recursive: true, force: true });
});

const gh = createGithubAdapter();

function cloneOf(origin: string): string {
  const dir = path.join(work, 'clone');
  expect(git(['clone', '-q', origin, dir]).code).toBe(0);
  return dir;
}

test('parseMergeSubject reads merge and squash subjects', () => {
  expect(gh.parseMergeSubject('Merge pull request #12 from me/feat', 'Add the thing\n')).toEqual({
    pr: 12,
    title: 'Add the thing',
  });
  expect(gh.parseMergeSubject('Add x (#13)', '')).toEqual({ pr: 13, title: 'Add x' });
  expect(gh.parseMergeSubject('Fix (#7) in docs', '')).toBeNull();
  expect(gh.parseMergeSubject('Merged PR 5: x', '')).toBeNull();
});

test('previewRef is the GitHub merge ref', () => {
  expect(gh.previewRef(4)).toBe('refs/pull/4/merge');
});

test('adapterFor github works and anything else is UNSUPPORTED_PLATFORM', () => {
  expect(adapterFor('github').kind).toBe('github');
  expect(() => adapterFor('azure')).toThrowError(expect.objectContaining({ code: 'UNSUPPORTED_PLATFORM' }));
});

test('makeOrigin builds GitHub-style subjects', () => {
  const { origin, shas } = makeOrigin(work, [
    { pr: 1, style: 'merge', files: { 'a.txt': 'a' } },
    { pr: 2, style: 'squash', files: { 'b.txt': 'b' } },
    { style: 'direct', files: { 'c.txt': 'c' } },
  ]);
  const subjects = shas.map((s) => git(['log', '-1', '--format=%s', s], origin).out[0]);
  expect(subjects).toEqual(['Merge pull request #1 from me/feat-1', 'Change 2 (#2)', 'Direct change 3']);
});

test('fetchPreview returns the merge sha of an existing pull ref', () => {
  const { origin } = makeOrigin(work, [{ pr: 1, style: 'squash', files: { 'a.txt': 'a' } }]);
  addPullRef(origin, 5, { 'feature.txt': 'f' });
  const r = gh.fetchPreview(cloneOf(origin), 5, 'main');
  const merge = git(['rev-parse', 'refs/pull/5/merge'], origin).out[0];
  const head = git(['rev-parse', 'refs/pull/5/head'], origin).out[0];
  expect(r).toEqual({ sha: merge, headSha: head, mergeRef: 'refs/pull/5/merge' });
});

test('fetchPreview on a missing ref is PR_REF_UNAVAILABLE', () => {
  const { origin } = makeOrigin(work, [{ pr: 1, style: 'squash', files: { 'a.txt': 'a' } }]);
  expect(gh.fetchPreview(cloneOf(origin), 99, 'main')).toEqual({ error: 'PR_REF_UNAVAILABLE' });
});

test('fetchPreview rejects a PR whose base is not on the target branch', () => {
  const { origin, shas } = makeOrigin(work, [
    { pr: 1, style: 'squash', files: { 'a.txt': 'a' } },
    { pr: 2, style: 'squash', files: { 'b.txt': 'b' } },
  ]);
  // `old` stops before main's tip, so the PR's base (main's tip) is not an ancestor of it.
  expect(git(['branch', 'old', shas[0]!], origin).code).toBe(0);
  addPullRef(origin, 6, { 'x.txt': 'x' });
  const clone = cloneOf(origin);
  expect(gh.fetchPreview(clone, 6, 'main')).toMatchObject({ mergeRef: 'refs/pull/6/merge' });
  expect(gh.fetchPreview(clone, 6, 'old')).toEqual({ error: 'PR_TARGETS_OTHER_BRANCH' });
});

test('fetchPreview with a target branch missing on origin is PR_REF_UNAVAILABLE', () => {
  const { origin } = makeOrigin(work, [{ pr: 1, style: 'squash', files: { 'a.txt': 'a' } }]);
  addPullRef(origin, 5, { 'f.txt': 'f' });
  expect(gh.fetchPreview(cloneOf(origin), 5, 'nope')).toEqual({ error: 'PR_REF_UNAVAILABLE' });
});

test('fetchPrDetails: missing gh, a failing gh or bad output is GH_UNAVAILABLE', async () => {
  for (const stub of [
    () => ({ code: 127, stdout: '' }),
    () => ({ code: 1, stdout: '' }),
    () => ({ code: 0, stdout: 'not json' }),
  ]) {
    expect(await createGithubAdapter(stub).fetchPrDetails(3, work)).toEqual({ unavailable: 'GH_UNAVAILABLE' });
  }
});

test('fetchPrDetails maps gh JSON and passes the expected command', async () => {
  const calls: { cmd: string; args: string[]; cwd?: string }[] = [];
  const a = createGithubAdapter((cmd, args, opts) => {
    calls.push({ cmd, args, cwd: opts?.cwd });
    return {
      code: 0,
      stdout: JSON.stringify({
        number: 3,
        title: 'T',
        state: 'MERGED',
        body: 'B',
        baseRefName: 'main',
        mergedAt: '2026-01-02T03:04:05Z',
      }),
    };
  });
  expect(await a.fetchPrDetails(3, work)).toEqual({
    pr: 3,
    title: 'T',
    state: 'MERGED',
    body: 'B',
    base: 'main',
    merged_at: '2026-01-02T03:04:05Z',
    source: 'gh',
  });
  expect(calls[0]).toEqual({
    cmd: 'gh',
    args: ['pr', 'view', '3', '--json', 'number,title,state,body,baseRefName,mergedAt'],
    cwd: work,
  });
});

test('runCommand: a missing executable is code 127 and never throws', () => {
  expect(runCommand('shipyard-no-such-tool-xyz', []).code).toBe(127);
});

test('runCommand: tail is the last two non-empty lines and is masked', () => {
  const secret = ['pass', 'word'].join('') + '=' + 'hunter22x';
  const r = runCommand(process.execPath, ['-e', `console.log('a\\n\\nb'); console.error('c ${secret}')`]);
  expect(r.code).toBe(0);
  expect(r.tail).toEqual(['b', 'c password=***']);
  expect(r.stderr).not.toContain('hunter22x');
});

test('git network commands never prompt: env and config are applied', () => {
  const saved = { a: process.env.GIT_ASKPASS, s: process.env.SSH_ASKPASS };
  process.env.GIT_ASKPASS = 'something';
  process.env.SSH_ASKPASS = 'something';
  try {
    const net = gitInvocation(['clone', '--', 'x', 'y']);
    expect(net.env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(net.env.GIT_ASKPASS).toBeUndefined();
    expect(net.env.SSH_ASKPASS).toBeUndefined();
    expect(net.args).toEqual(expect.arrayContaining(['credential.helper=', 'core.askPass=']));
    expect(gitInvocation(['-c', 'protocol.ext.allow=never', 'clone', 'x']).args).toContain('core.askPass=');
    const local = gitInvocation(['status']);
    expect(local.args).not.toContain('core.askPass=');
    expect(local.env.GIT_TERMINAL_PROMPT).toBe('0');
  } finally {
    if (saved.a === undefined) delete process.env.GIT_ASKPASS;
    else process.env.GIT_ASKPASS = saved.a;
    if (saved.s === undefined) delete process.env.SSH_ASKPASS;
    else process.env.SSH_ASKPASS = saved.s;
  }
});
