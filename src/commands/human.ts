import {
  FORMAL_DECISIONS,
  bindingFingerprint,
  cleanApproverName,
  CODE_RE,
  createRequest,
  claimRequest,
  deleteRequest,
  executeDecision,
  hasExecutor,
  loadRequest,
  printable,
  validateStoredArgs,
  REQUEST_ARGS,
} from '../core/human.js';
import { t, type MessageKey } from '../i18n/index.js';
import { scanRuns } from '../core/run.js';
import { appendEvent } from '../core/store.js';
import { fail, type Args, type CommandDef, type OptionDef, type Result } from '../core/result.js';
import { isInteractive, prompt, say } from '../core/tty.js';

/** Terminal prompt texts, as catalog keys (a unit test checks both languages). */
export const PROMPT_FINGERPRINT: MessageKey = 'human.promptFingerprint';
export const PROMPT_NAME: MessageKey = 'human.promptName';

const argOptions: Record<string, OptionDef> = Object.fromEntries(
  REQUEST_ARGS.map((k) => [k, { type: 'string' } as OptionDef]),
);

const ttyRequired = (command: string, needs: string[]): Result => ({
  command,
  status: 'BLOCKED',
  reasons: ['HUMAN_TTY_REQUIRED'],
  needs,
});

export const requestCommand: CommandDef = {
  name: 'request',
  tier: 'system',
  options: argOptions,
  run: async (a) => {
    const decision = a._[0];
    if (!decision) fail('INVALID_ARGUMENT', t('human.usageRequest'));
    const { code, fingerprint } = createRequest(decision, a);
    return {
      command: 'request',
      status: 'NEED_USER',
      decision,
      code,
      fingerprint8: fingerprint.slice(0, 8),
      needs: [t('human.runApprove', { code })],
    };
  },
};

export const approveCommand: CommandDef = {
  name: 'approve',
  tier: 'formal',
  run: async (a) => {
    // The TTY check comes first and nothing else can skip it.
    if (!isInteractive()) {
      return ttyRequired('approve', [t('human.runApproveYourself')]);
    }
    const raw = (a._[0] ?? '').toUpperCase();
    if (!CODE_RE.test(raw)) fail('INVALID_ARGUMENT', t('human.usageApprove'));
    const req = loadRequest(raw);
    if (!req) return { command: 'approve', status: 'BLOCKED', reasons: ['REQUEST_NOT_FOUND'] };
    const clean = validateStoredArgs(req.args, req.decision);
    if (!(Date.parse(req.expires_at) > Date.now())) {
      deleteRequest(raw);
      return { command: 'approve', status: 'BLOCKED', reasons: ['REQUEST_EXPIRED'] };
    }
    const args = { _: [], ...clean } as Args;
    let fp: string;
    try {
      fp = bindingFingerprint(req.decision, args);
    } catch {
      fp = '';
    }
    if (!fp || fp !== req.binding_fingerprint) {
      return { command: 'approve', status: 'BLOCKED', reasons: ['REQUEST_STALE'] };
    }
    if (!hasExecutor(req.decision)) {
      return { command: 'approve', status: 'BLOCKED', reasons: ['NOT_IN_M1'], decision: req.decision };
    }
    say(t('human.sayDecision', { value: printable(req.decision) }));
    for (const [k, v] of Object.entries(clean)) say(`  --${printable(k)}: ${printable(v)}`);
    say(t('human.sayFingerprint', { value: printable(fp) }));
    say(t('human.sayExpires', { value: printable(req.expires_at) }));
    const typed = (await prompt(t(PROMPT_FINGERPRINT))).trim().toLowerCase();
    const nameRaw = await prompt(t(PROMPT_NAME));
    if (typed !== fp.slice(0, 8)) {
      return { command: 'approve', status: 'BLOCKED', reasons: ['CONFIRMATION_MISMATCH'] };
    }
    const approvedBy = cleanApproverName(nameRaw);
    let fpNow = '';
    try {
      fpNow = bindingFingerprint(req.decision, args);
    } catch {
      /* stale */
    }
    if (fpNow !== fp) return { command: 'approve', status: 'BLOCKED', reasons: ['REQUEST_STALE'] };
    // Claim before executing: success or failure leaves the request used, never replayable.
    if (!claimRequest(raw)) return { command: 'approve', status: 'BLOCKED', reasons: ['REQUEST_ALREADY_USED'] };
    const result = await executeDecision(req.decision, args, approvedBy, fp);
    // An executor that refuses on a business rule (for example BASELINE_EXISTS) reports it as `blocked`.
    if (typeof result.blocked === 'string') {
      const reasons = Array.isArray(result.reasons) ? (result.reasons as string[]) : [result.blocked];
      const extra = result.details ? { details: result.details, problems: result.problems } : {};
      return { command: 'approve', status: 'BLOCKED', reasons, decision: req.decision, ...extra };
    }
    const runId = clean['run-id'];
    if (runId) {
      const row = scanRuns().find((r) => r.run_id === runId);
      if (row) appendEvent(row.dir, 'decision-approved', { decision: req.decision, approved_by: approvedBy });
    }
    // An executor can ask for the person's next step (for example open follow-up checks): NEED_USER, exit 2.
    if (result.need_user === true) {
      const needs = Array.isArray(result.needs) ? (result.needs as string[]) : [];
      return { command: 'approve', status: 'NEED_USER', decision: req.decision, approved_by: approvedBy, result, needs };
    }
    return { command: 'approve', status: 'DONE', decision: req.decision, approved_by: approvedBy, result };
  },
};

/** Formal decisions that are their own command. record-approval:* actions live inside record-approval. */
const directNames = FORMAL_DECISIONS.filter((d) => !d.includes(':'));

export const formalStubs: CommandDef[] = directNames.map((name) => ({
  name,
  tier: 'formal' as const,
  run: async () =>
    ttyRequired(name, [`shipyard-oss request ${name} [--run-id <id>] ...`, t('human.thenApprove')]),
}));

export const humanCommands: CommandDef[] = [requestCommand, approveCommand, ...formalStubs];
