import { reason } from '../i18n/index.js';

export interface G1Input {
  /** Numbers of `--exclude-pr` PRs that are still inside the delivered range. */
  excludedPresent: number[];
  deliveryFileCount: number;
  /** PRs merged inside the commit range but not in the selection ("PR<n>"). */
  outside: string[];
  /** Selected PRs already contained in the baseline ("PR<n>"). */
  beforeBase: string[];
  label: string;
  baseline: string;
  baselineSource: string;
  /** Set when the acquired shipyard.config.json differs from the approved profile. */
  configChanged: boolean;
  /** Set when the committed shipyard.config.json cannot be read or is invalid ("<CODE>: <msg>"). */
  configProblem: string | null;
}

export interface G1Verdict {
  status: 'PASS' | 'NEED_USER' | 'BLOCKED';
  reasons: string[];
}

/** G1: BLOCKED reasons first; NEED_USER reasons are still listed when the gate is already BLOCKED. */
export function evaluateG1(i: G1Input): G1Verdict {
  const reasons: string[] = [];
  let status: G1Verdict['status'] = 'PASS';
  const raise = (to: 'NEED_USER' | 'BLOCKED', reason: string): void => {
    reasons.push(reason);
    if (to === 'BLOCKED' || status === 'PASS') status = to;
  };
  if (i.configProblem) raise('BLOCKED', i.configProblem);
  if (i.excludedPresent.length > 0) {
    raise('BLOCKED', reason('EXCLUDED_PR_IN_RANGE', 'analyze.g1ExcludedPr', { list: i.excludedPresent.map((n) => `PR${n}`).join(',') }));
  }
  if (i.deliveryFileCount === 0) raise('BLOCKED', reason('EMPTY_SCOPE', 'analyze.g1EmptyScope'));
  if (i.outside.length > 0) {
    raise('NEED_USER', reason('PR_OUTSIDE_SELECTION', 'analyze.g1OutsideSelection', { list: i.outside.join(','), label: i.label }));
  }
  if (i.beforeBase.length > 0) {
    raise(
      'NEED_USER',
      reason('PR_SELECTION_BEFORE_BASELINE', 'analyze.g1BeforeBaseline', {
        list: i.beforeBase.join(','),
        baseline: i.baseline.slice(0, 8),
        source: i.baselineSource,
      }),
    );
  }
  if (i.configChanged) {
    raise('NEED_USER', reason('PROJECT_CONFIG_CHANGED', 'analyze.g1ConfigChanged'));
  }
  return { status, reasons };
}
