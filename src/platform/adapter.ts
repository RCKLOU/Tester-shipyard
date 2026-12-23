import { runCommand } from '../core/exec.js';
import type { PlatformAdapter, PlatformKind, PreviewResult, PrDetails } from './types.js';

type ExecResult = { code: number; stdout: string };
export type Exec = (cmd: string, args: string[], opts?: { cwd?: string }) => ExecResult | Promise<ExecResult>;

export interface MergeRule {
  re: RegExp;
  on: 'subject' | 'message';
  title: 'group' | 'group-or-subject' | 'subject' | 'body-first-line';
}

export interface AdapterConfig {
  kind: PlatformKind;
  /** Tried in order; first match wins. Group `pr` is the number; group `title` is used when title === 'group'. */
  rules: MergeRule[];
  previewRef(pr: number): string;
  fetchPreview(src: string, pr: number, branch: string): PreviewResult;
  detailsCommand(pr: number): { cmd: string; args: string[] };
  mapDetails(json: Record<string, unknown>): Omit<PrDetails, 'source'> | null;
  cli: PlatformAdapter['cli'];
}

const firstLine = (text: string): string => text.split(/\r?\n/).find((l) => l.trim() !== '')?.trim() ?? '';

/** First matching rule wins; null when none match. */
export function parseWithRules(rules: MergeRule[], subject: string, body: string): { pr: number; title: string } | null {
  for (const rule of rules) {
    const m = rule.re.exec(rule.on === 'subject' ? subject : `${subject}

${body}`);
    const captured = m?.groups?.pr ?? '';
    const pr = /^\d+$/.test(captured) ? Number(captured) : 0;
    if (!m || !Number.isSafeInteger(pr) || pr <= 0) continue;
    const title =
      rule.title === 'group'
        ? (m.groups?.title ?? '')
        : rule.title === 'group-or-subject'
          ? (m.groups?.title ?? subject)
          : rule.title === 'subject'
            ? subject
            : firstLine(body);
    return { pr, title };
  }
  return null;
}

export function createAdapter(config: AdapterConfig, exec: Exec = runCommand): PlatformAdapter {
  return {
    kind: config.kind,
    cli: config.cli,
    parseMergeSubject: (subject, body) => parseWithRules(config.rules, subject, body),
    previewRef: config.previewRef,
    fetchPreview: config.fetchPreview,
    async fetchPrDetails(pr, cwd) {
      const { cmd, args } = config.detailsCommand(pr);
      const unavailable = { unavailable: config.cli.unavailable };
      const r = await exec(cmd, args, { cwd });
      if (r.code !== 0) return unavailable;
      try {
        const mapped = config.mapDetails(JSON.parse(r.stdout) as Record<string, unknown>);
        return mapped && Number.isInteger(mapped.pr) ? { ...mapped, source: config.cli.source } : unavailable;
      } catch {
        return unavailable;
      }
    },
  };
}
