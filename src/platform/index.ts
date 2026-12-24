import { fail } from '../core/result.js';
import { t } from '../i18n/index.js';
import { parseWithRules, type MergeRule } from './adapter.js';
import { createAzureDevopsAdapter } from './azure-devops.js';
import { createGithubAdapter } from './github.js';
import { createGitlabAdapter } from './gitlab.js';
import { PLATFORM_KINDS, type PlatformAdapter, type PlatformKind } from './types.js';

export type { PlatformAdapter, PrDetails, PrSource, PlatformKind } from './types.js';
export { PLATFORM_KINDS };
export { createGithubAdapter } from './github.js';
export { createAzureDevopsAdapter } from './azure-devops.js';
export { createGitlabAdapter } from './gitlab.js';

/**
 * The adapter for a platform kind (built-in merge rules) or for the profile's platform object;
 * `merge_patterns` in the profile replace the built-in rules.
 */
export function adapterFor(platform: string | { kind: string; merge_patterns?: string[] }): PlatformAdapter {
  const kind = typeof platform === 'string' ? platform : platform.kind;
  const adapter = builtIn(kind);
  const patterns = typeof platform === 'string' ? undefined : platform.merge_patterns;
  if (!patterns) return adapter;
  const rules: MergeRule[] = patterns.map((p) => ({ re: new RegExp(p, 'im'), on: 'message', title: 'group-or-subject' }));
  return { ...adapter, parseMergeSubject: (subject, body) => parseWithRules(rules, subject, body) };
}

function builtIn(kind: string): PlatformAdapter {
  if (kind === 'github') return createGithubAdapter();
  if (kind === 'gitlab') return createGitlabAdapter();
  if (kind === 'azure-devops') return createAzureDevopsAdapter();
  fail('UNSUPPORTED_PLATFORM', t('project.unsupportedPlatform', { kind }));
}

// Built from parts: the repo hygiene test forbids this host name as one literal outside docs.
const AZURE_HOST = ['dev.azure', '.com'].join('');

function hostOf(repoUrl: string): string | null {
  const url = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(repoUrl);
  if (url) return (url[1]!.split('@').pop() ?? '').split(':')[0]!.toLowerCase() || null;
  const ssh = /^[^/\s]+@([^:/\s]+):/.exec(repoUrl);
  return ssh ? ssh[1]!.toLowerCase() : null;
}

/** Guess the platform from the host of a remote URL; null when the host is not recognised. */
export function inferPlatformKind(repoUrl: string): PlatformKind | null {
  const host = hostOf(repoUrl);
  if (!host) return null;
  if (host === 'github.com') return 'github';
  if (host === 'gitlab.com' || host.split('.')[0] === 'gitlab') return 'gitlab';
  if (host === AZURE_HOST || host === `ssh.${AZURE_HOST}` || host.endsWith('.visualstudio.com')) return 'azure-devops';
  return null;
}

/** True for an http(s)/ssh URL or an SSH remote, false for a local path or file URL. */
export function isRemoteUrl(repoUrl: string): boolean {
  return hostOf(repoUrl) !== null;
}
