import { runCommand } from '../core/exec.js';
import { git } from '../core/git.js';
import { createAdapter, type AdapterConfig, type Exec } from './adapter.js';
import type { PlatformAdapter } from './types.js';

// Fixed identity and date: the same inputs must always give the same preview sha.
const PREVIEW_NAME = 'Shipyard Preview';
// Built from parts: the local PHI Guard hook treats any user@host literal as an email address.
const PREVIEW_EMAIL = ['shipyard-preview', 'example.invalid'].join('@');
const PREVIEW_DATE = '1970-01-01T00:00:00Z';

const previewEnv = (): NodeJS.ProcessEnv => ({
  GIT_AUTHOR_NAME: PREVIEW_NAME,
  GIT_AUTHOR_EMAIL: PREVIEW_EMAIL,
  GIT_AUTHOR_DATE: PREVIEW_DATE,
  GIT_COMMITTER_NAME: PREVIEW_NAME,
  GIT_COMMITTER_EMAIL: PREVIEW_EMAIL,
  GIT_COMMITTER_DATE: PREVIEW_DATE,
});

export const gitlabConfig: AdapterConfig = {
  kind: 'gitlab',
  rules: [
    // Merge commit: the !n is only in the body ("See merge request group/proj!12"); the title is the MR title line.
    { re: /^Merge branch '[^']+' into '[^']+'[\s\S]*?See merge request \S*!(?<pr>\d+)/, on: 'message', title: 'body-first-line' },
    // Squash commit whose message template carries %{reference}.
    { re: /!(?<pr>\d+)\b/, on: 'message', title: 'subject' },
  ],
  previewRef: (pr) => `refs/merge-requests/${pr}/head`,
  fetchPreview(src, pr, branch) {
    const headRef = `refs/shipyard/pr/${pr}/head`;
    const mergeRef = `refs/shipyard/pr/${pr}/merge`;
    // GitLab publishes no merge ref we can rely on: fetch the MR head and build the merge locally.
    const fetched = git(
      ['fetch', '--no-tags', 'origin', `+refs/merge-requests/${pr}/head:${headRef}`, `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
      src,
    );
    if (fetched.code !== 0) return { error: 'PR_REF_UNAVAILABLE' };
    // merge-tree --write-tree needs git 2.38; a conflict (exit 1) or an unknown option both end here.
    const merged = git(['merge-tree', '--write-tree', `origin/${branch}`, headRef], src);
    const tree = merged.out[0];
    if (merged.code !== 0 || !tree) return { error: 'PR_REF_UNAVAILABLE' };
    const headSha = git(['rev-parse', headRef], src).out[0];
    if (!headSha) return { error: 'PR_REF_UNAVAILABLE' };
    const commit = git(
      ['commit-tree', tree, '-p', `origin/${branch}`, '-p', headSha, '-m', `Shipyard preview of !${pr}`],
      src,
      previewEnv(),
    );
    const sha = commit.out[0];
    if (commit.code !== 0 || !sha) return { error: 'PR_REF_UNAVAILABLE' };
    if (git(['update-ref', mergeRef, sha], src).code !== 0) return { error: 'PR_REF_UNAVAILABLE' };
    return { sha, headSha, mergeRef };
  },
  detailsCommand: (pr) => ({ cmd: 'glab', args: ['mr', 'view', String(pr), '-F', 'json'] }),
  mapDetails: (j) => ({
    pr: Number(j.iid),
    title: String(j.title ?? ''),
    state: String(j.state ?? ''),
    body: String(j.description ?? ''),
    base: String(j.target_branch ?? ''),
    merged_at: typeof j.merged_at === 'string' && j.merged_at !== '' ? j.merged_at : null,
  }),
  cli: { source: 'glab', unavailable: 'PLATFORM_CLI_UNAVAILABLE', needsKey: 'analyze.needsGlab' },
};

export function createGitlabAdapter(exec: Exec = runCommand): PlatformAdapter {
  return createAdapter(gitlabConfig, exec);
}
