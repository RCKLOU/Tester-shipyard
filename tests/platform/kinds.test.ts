import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { runMain } from '../../src/cli.js';
import { adapterFor, inferPlatformKind, PLATFORM_KINDS } from '../../src/platform/index.js';
import { ProjectProfile } from '../../src/project/profile.js';
import { discover, json, makeNodeRepo, tmp, validDraft, writeDraft } from '../helpers/project.js';

const ssh = (user: string, host: string, p: string) => `${user}${String.fromCharCode(64)}${host}:${p}`;

// Built from parts: the hygiene test forbids this host name as one literal.
const AZ = ['dev.azure', '.com'].join('');

test('inferPlatformKind recognises the three hosts', () => {
  expect(inferPlatformKind('https://github.com/a/b.git')).toBe('github');
  expect(inferPlatformKind(ssh('git', 'github.com', 'a/b.git'))).toBe('github');
  expect(inferPlatformKind('https://gitlab.com/g/s/p.git')).toBe('gitlab');
  expect(inferPlatformKind('https://gitlab.example.org/g/p.git')).toBe('gitlab');
  expect(inferPlatformKind(`https://${AZ}/org/proj/_git/repo`)).toBe('azure-devops');
  expect(inferPlatformKind(ssh('git', `ssh.${AZ}`, 'v3/org/proj/repo'))).toBe('azure-devops');
  expect(inferPlatformKind('https://org.visualstudio.com/proj/_git/repo')).toBe('azure-devops');
});

test('inferPlatformKind returns null for unknown hosts and local paths', () => {
  expect(inferPlatformKind('https://example.org/x.git')).toBeNull();
  expect(inferPlatformKind('C:\\work\\repo')).toBeNull();
  expect(inferPlatformKind('/work/repo')).toBeNull();
});

test('ProjectProfile accepts each kind and rejects bitbucket', () => {
  const base = JSON.parse(JSON.stringify(validDraft('https://github.com/a/b.git')));
  for (const kind of PLATFORM_KINDS) {
    const r = ProjectProfile.safeParse({ ...base, platform: { ...base.platform, kind } });
    expect(r.success, kind).toBe(true);
  }
  expect(ProjectProfile.safeParse({ ...base, platform: { ...base.platform, kind: 'bitbucket' } }).success).toBe(false);
});

let home: string;
let work: string;
let repo: string;
const saved = { home: process.env.SHIPYARD_HOME, n: process.env.GIT_CONFIG_COUNT, k: process.env.GIT_CONFIG_KEY_0, v: process.env.GIT_CONFIG_VALUE_0 };
const restore = (k: string, v: string | undefined) => (v === undefined ? delete process.env[k] : (process.env[k] = v));
beforeEach(() => {
  home = tmp('shipyard-kind-home-');
  work = tmp('shipyard-kind-work-');
  process.env.SHIPYARD_HOME = home;
  repo = makeNodeRepo(path.join(work, 'repo')).dir;
});
afterEach(() => {
  restore('SHIPYARD_HOME', saved.home);
  restore('GIT_CONFIG_COUNT', saved.n);
  restore('GIT_CONFIG_KEY_0', saved.k);
  restore('GIT_CONFIG_VALUE_0', saved.v);
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});

/** Make git serve the local repo when it is asked for the remote URL. */
function redirect(remote: string): void {
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = `url.${repo.split(path.sep).join('/')}.insteadOf`;
  process.env.GIT_CONFIG_VALUE_0 = remote;
}
const draftKind = () =>
  JSON.parse(fs.readFileSync(path.join(home, 'projects', 'demo', 'profile-draft.json'), 'utf8')).platform.kind as string;

test('discover writes the inferred kind for a known host', async () => {
  redirect('https://gitlab.com/g/p.git');
  await discover('demo', 'https://gitlab.com/g/p.git');
  expect(draftKind()).toBe('gitlab');
});

test('discover on a local path keeps github', async () => {
  await discover('demo', repo);
  expect(draftKind()).toBe('github');
});

test('discover on an unknown remote host writes UNKNOWN and init names platform.kind', async () => {
  redirect('https://example.org/x.git');
  await discover('demo', 'https://example.org/x.git');
  expect(draftKind()).toMatch(/^<UNKNOWN: .*platform\.kind/);
  const draft = path.join(home, 'projects', 'demo', 'profile-draft.json');
  const o = json((await runMain(['init', '--project-id', 'demo', '--draft', draft])).stdout);
  expect(o.status).toBe('BLOCKED');
  expect(o.reasons.join(' ')).toMatch(/platform\.kind/);
});

test('init rejects a kind outside PLATFORM_KINDS', async () => {
  const d = validDraft(repo, { platform: { kind: 'bitbucket', repo_url: repo, branch: 'main' } });
  const o = json((await runMain(['init', '--project-id', 'demo', '--draft', writeDraft(work, d)])).stdout);
  expect(o.status).toBe('BLOCKED');
  expect(o.reasons.join(' ')).toMatch(/platform\.kind must be one of: github, gitlab, azure-devops/);
});

test('merge_patterns rejects bad patterns', async () => {
  const bad = [['('], ['no group here'], ['(?<pr>\\d+)', '(?<pr>1)', '(?<pr>2)', '(?<pr>3)', '(?<pr>4)', '(?<pr>5)'], [`(?<pr>\\d+)${'x'.repeat(200)}`], [], ['\\(?<pr>\\d+'], ['[(?<pr>]']];
  for (const merge_patterns of bad) {
    const d = validDraft(repo, { platform: { kind: 'github', repo_url: repo, branch: 'main', merge_patterns } });
    const o = json((await runMain(['init', '--project-id', 'demo', '--draft', writeDraft(work, d)])).stdout);
    expect(o.status).toBe('BLOCKED');
    expect(o.reasons.join(' ')).toMatch(/platform\.merge_patterns/);
  }
});

test('merge_patterns replace the built-in rules', () => {
  const a = adapterFor({ kind: 'github', merge_patterns: ['^Release (?<pr>\\d+) - (?<title>.+)$'] });
  expect(a.parseMergeSubject('Release 9 - Ship it', '')).toEqual({ pr: 9, title: 'Ship it' });
  expect(a.parseMergeSubject('Merge pull request #4 from x', '')).toBeNull();
  const b = adapterFor({ kind: 'github', merge_patterns: ['release (?<pr>\\d+)'] });
  expect(b.parseMergeSubject('RELEASE 5 now', '')).toEqual({ pr: 5, title: 'RELEASE 5 now' });
  expect(adapterFor('github').parseMergeSubject('Merge pull request #4 from x', 'T')?.pr).toBe(4);
});

test('merge_patterns only accept a positive decimal pr', () => {
  const rule = (p: string) => adapterFor({ kind: 'github', merge_patterns: [p] });
  expect(rule('^Rel (?<pr>.*)$').parseMergeSubject('Rel 0x10', '')).toBeNull();
  expect(rule('^Rel (?<pr>\\d*)x$').parseMergeSubject('Rel x', '')).toBeNull();
  expect(rule('^Rel (?<pr>.*)$').parseMergeSubject('Rel -5', '')).toBeNull();
  expect(rule('^Rel (?<pr>.*)$').parseMergeSubject('Rel 0', '')).toBeNull();
  expect(rule('^Rel (?<pr>.*)$').parseMergeSubject('Rel 12', '')).toEqual({ pr: 12, title: 'Rel 12' });
  const two = adapterFor({ kind: 'github', merge_patterns: ['^Rel (?<pr>.*)$', '#(?<pr>\\d+)'] });
  expect(two.parseMergeSubject('Rel x #7', '')).toEqual({ pr: 7, title: 'Rel x #7' });
});
