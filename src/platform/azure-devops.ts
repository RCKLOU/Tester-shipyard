import { runCommand } from '../core/exec.js';
import { git } from '../core/git.js';
import { createAdapter, type AdapterConfig, type Exec } from './adapter.js';
import type { PlatformAdapter } from './types.js';

export const azureDevopsConfig: AdapterConfig = {
  kind: 'azure-devops',
  // Merge and squash completions share one subject.
  rules: [{ re: /^Merged PR (?<pr>\d+): (?<title>.+)$/, on: 'subject', title: 'group' }],
  previewRef: (pr) => `refs/pull/${pr}/merge`,
  fetchPreview(src, pr, branch) {
    const mergeRef = `refs/pull/${pr}/merge`;
    const merge = `refs/shipyard/pr/${pr}/merge`;
    // Azure DevOps has no refs/pull/<n>/head: the PR head is the merge commit's second parent.
    const fetched = git(['fetch', '--no-tags', 'origin', `+${mergeRef}:${merge}`], src);
    if (fetched.code !== 0) return { error: 'PR_REF_UNAVAILABLE' };
    const refreshed = git(['fetch', '--no-tags', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], src);
    if (refreshed.code !== 0) return { error: 'PR_REF_UNAVAILABLE' };
    const sha = git(['rev-parse', merge], src).out[0];
    const headSha = git(['rev-parse', `${merge}^2`], src).out[0];
    const parent = git(['rev-parse', `${merge}^1`], src).out[0];
    if (!sha || !headSha || !parent) return { error: 'PR_REF_UNAVAILABLE' };
    const onBranch = git(['merge-base', '--is-ancestor', parent, `origin/${branch}`], src);
    if (onBranch.code === 1) return { error: 'PR_TARGETS_OTHER_BRANCH' };
    if (onBranch.code !== 0) return { error: 'PR_REF_UNAVAILABLE' };
    return { sha, headSha, mergeRef };
  },
  detailsCommand: (pr) => ({ cmd: 'az', args: ['repos', 'pr', 'show', '--id', String(pr), '--output', 'json'] }),
  mapDetails: (j) => {
    const status = String(j.status ?? '');
    return {
      pr: Number(j.pullRequestId),
      title: String(j.title ?? ''),
      state: status,
      body: String(j.description ?? ''),
      base: String(j.targetRefName ?? '').replace(/^refs\/heads\//, ''),
      merged_at: status === 'completed' && typeof j.closedDate === 'string' && j.closedDate !== '' ? j.closedDate : null,
    };
  },
  cli: { source: 'az', unavailable: 'PLATFORM_CLI_UNAVAILABLE', needsKey: 'analyze.needsAz' },
};

/**
 * Windows installs `az.cmd`, which spawn cannot start directly (ENOENT without a shell, EINVAL since the CVE-2024-27980 fix),
 * so there `az` goes through cmd.exe. Every token is a fixed literal or the integer PR number; nothing else uses a shell.
 */
export function azExec(run: Exec = runCommand, platform: NodeJS.Platform = process.platform): Exec {
  if (platform !== 'win32') return run;
  return (cmd, args, opts) => (cmd === 'az' ? run('cmd.exe', ['/d', '/s', '/c', 'az', ...args], opts) : run(cmd, args, opts));
}

/** An injected `exec` is used as given; only the default runner gets the Windows cmd.exe route. */
export function createAzureDevopsAdapter(exec?: Exec): PlatformAdapter {
  return createAdapter(azureDevopsConfig, exec ?? azExec());
}
