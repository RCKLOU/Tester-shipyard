import type { MessageKey } from '../i18n/index.js';

export type PrSource = 'gh' | 'glab' | 'az' | 'manual';

export interface PrDetails {
  pr: number;
  title: string;
  state: string;
  body: string;
  base: string;
  merged_at: string | null;
  source: PrSource;
}

export type PreviewResult =
  | { sha: string; headSha: string; mergeRef: string }
  | { error: 'PR_REF_UNAVAILABLE' | 'PR_TARGETS_OTHER_BRANCH' };

export const PLATFORM_KINDS = ['github', 'gitlab', 'azure-devops'] as const;
export type PlatformKind = (typeof PLATFORM_KINDS)[number];

export interface PlatformAdapter {
  kind: PlatformKind;
  cli: { source: Exclude<PrSource, 'manual'>; unavailable: 'GH_UNAVAILABLE' | 'PLATFORM_CLI_UNAVAILABLE'; needsKey: MessageKey };
  parseMergeSubject(subject: string, body: string): { pr: number; title: string } | null;
  previewRef(pr: number): string;
  fetchPreview(src: string, pr: number, branch: string): PreviewResult;
  fetchPrDetails(pr: number, cwd: string): Promise<PrDetails | { unavailable: string }>;
}
