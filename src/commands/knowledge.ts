import { cleanApproverName } from '../core/human.js';
import { protectText } from '../core/redact.js';
import { fail, type CommandDef } from '../core/result.js';
import { assertNotTerminal, loadRun } from '../core/run.js';
import { reason, t } from '../i18n/index.js';
import { confirmFromRun, confirmProject } from '../project/knowledge.js';
import { optStr, reqToken } from './acquire.js';

export const knowledgeConfirmCommand: CommandDef = {
  name: 'knowledge-confirm',
  tier: 'general',
  options: {
    'project-id': { type: 'string' },
    'run-id': { type: 'string' },
    'approved-by': { type: 'string' },
    reason: { type: 'string' },
  },
  run: async (a) => {
    const id = reqToken(a, 'project-id');
    const by = optStr(a, 'approved-by');
    if (!by) fail('INVALID_ARGUMENT', t('core.argRequired', { name: 'approved-by' }));
    const approvedBy = cleanApproverName(by);
    const note = protectText(optStr(a, 'reason') ?? '');
    if (note.length > 500) fail('INVALID_ARGUMENT', t('core.noteTooLong'));

    if (optStr(a, 'run-id') !== undefined) {
      const runId = reqToken(a, 'run-id');
      const run = loadRun(runId);
      assertNotTerminal(run);
      if (run.task.project_id !== id) {
        fail('INVALID_ARGUMENT', t('project.knowledgeRunOtherProject', { runId, other: run.task.project_id, id }));
      }
      const r = confirmFromRun(run, approvedBy, note);
      if ('blocked' in r) {
        const why =
          r.blocked === 'KNOWLEDGE_NOT_CHECKED'
            ? reason('KNOWLEDGE_NOT_CHECKED', 'project.knowledgeNotChecked')
            : r.blocked === 'KNOWLEDGE_PRE_MERGE'
              ? reason('KNOWLEDGE_PRE_MERGE', 'project.knowledgePreMerge')
              : r.blocked;
        return { command: 'knowledge-confirm', status: 'BLOCKED', reasons: [why] };
      }
      return {
        command: 'knowledge-confirm',
        status: 'DONE',
        project_id: id,
        run_id: runId,
        head: r.knowledge.head,
        files: Object.keys(r.knowledge.files).length,
        fingerprint8: r.knowledge.fingerprint.slice(0, 8),
        accepted_changes: r.accepted,
        new_baseline: r.newBaseline,
        categories: [...new Set(Object.values(r.knowledge.files).map((e) => e.category))],
        next: t('project.knowledgeConfirmNext', { head: r.knowledge.head.slice(0, 8) }),
      };
    }

    const k = confirmProject(id, approvedBy, note);
    if (k === null) {
      return { command: 'knowledge-confirm', status: 'BLOCKED', reasons: [reason('NO_DISCOVERY', 'project.knowledgeNoDiscovery')] };
    }
    const categories = [...new Set(Object.values(k.files).map((e) => e.category))];
    return {
      command: 'knowledge-confirm',
      status: 'DONE',
      project_id: id,
      head: k.head,
      files: Object.keys(k.files).length,
      categories,
      fingerprint8: k.fingerprint.slice(0, 8),
      next: t('project.knowledgeConfirmNext', { head: k.head.slice(0, 8) }),
    };
  },
};

export const knowledgeCommands: CommandDef[] = [knowledgeConfirmCommand];
