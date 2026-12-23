import { runCommand } from '../core/exec.js';
import { git } from '../core/git.js';
import { createAdapter, type AdapterConfig, type Exec } from './adapter.js';
import type { PlatformAdapter } from './types.js';

export const githubConfig: AdapterConfig = {
  kind: 'github',
  rules: [
    { re: /^Merge pull request #(?<pr>\d+) from \S+/, on: 'subject', title: 'body-first-line' },
    { re: /^(?<title>.*) \(#(?<pr>\d+)\)$/, on: 'subject', title: 'group' },
  ],
  previewRef: (pr) => `refs/pull/${pr}/merge`,
  fetchPreview(src, pr, branch) {
    const mergeRef = `refs/pull/${pr}/merge`;
    const local = `refs/shipyard/pr/${pr}`;
    const fetched = git(
      ['fetch', '--no-tags', 'origin', `+${mergeRef}:${local}/merge`, `+refs/pull/${pr}/head:${local}/head`],
      src,
    );
    if (fetched.code !== 0) return { error: 'PR_REF_UNAVAILABLE' };
    const refreshed = git(['fetch', '--no-tags', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], src);
    if (refreshed.code !== 0) return { error: 'PR_REF_UNAVAILABLE' };
    const sha = git(['rev-parse', `${local}/merge`], src).out[0];
    const headSha = git(['rev-parse', `${local}/head`], src).out[0];
    const parent = git(['rev-parse', `${local}/merge^1`], src).out[0];
    if (!sha || !headSha || !parent) return { error: 'PR_REF_UNAVAILABLE' };
    const onBranch = git(['merge-base', '--is-ancestor', parent, `origin/${branch}`], src);
    if (onBranch.code === 1) return { error: 'PR_TARGETS_OTHER_BRANCH' };
    if (onBranch.code !== 0) return { error: 'PR_REF_UNAVAILABLE' };
    return { sha, headSha, mergeRef };
  },
  detailsCommand: (pr) => ({
    cmd: 'gh',
    args: ['pr', 'view', String(pr), '--json', 'number,title,state,body,baseRefName,mergedAt'],
  }),
  mapDetails: (j) => ({
    pr: Number(j.number),
    title: String(j.title ?? ''),
    state: String(j.state ?? ''),
    body: String(j.body ?? ''),
    base: String(j.baseRefName ?? ''),
    merged_at: typeof j.mergedAt === 'string' && j.mergedAt !== '' ? j.mergedAt : null,
  }),
  cli: { source: 'gh', unavailable: 'GH_UNAVAILABLE', needsKey: 'analyze.needsGh' },
};

export function createGithubAdapter(exec: Exec = runCommand): PlatformAdapter {
  return createAdapter(githubConfig, exec);
}
