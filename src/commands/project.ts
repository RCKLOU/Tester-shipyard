import { assertSafeToken } from '../core/redact.js';
import { fail, type Args, type CommandDef } from '../core/result.js';
import { t } from '../i18n/index.js';
// Side effect: registers the runbook-confirm executor that `approve` runs (like approve.js below).
import '../deploy/runbook-confirm.js';
import '../deploy/approvals.js';
import '../deploy/after-deploy.js';
import '../project/approve.js';
import { discoverProject } from '../project/discover.js';
import { initProject } from '../project/init.js';
import { MODES, readinessResult, type Mode } from '../project/readiness.js';

function projectId(a: Args): string {
  const v = a['project-id'];
  if (typeof v !== 'string' || !v) fail('INVALID_ARGUMENT', t('core.argRequired', { name: 'project-id' }));
  assertSafeToken(v, '--project-id');
  return v;
}

export const discoverCommand: CommandDef = {
  name: 'discover',
  tier: 'system',
  options: { 'project-id': { type: 'string' }, 'repo-url': { type: 'string' }, branch: { type: 'string' } },
  run: async (a) => {
    const id = projectId(a);
    const url = a['repo-url'];
    if (typeof url !== 'string' || !url) fail('INVALID_ARGUMENT', t('core.argRequired', { name: 'repo-url' }));
    const branch = typeof a.branch === 'string' && a.branch ? a.branch : undefined;
    if (branch?.startsWith('-')) fail('INVALID_ARGUMENT', t('project.branchDash'));
    return discoverProject(id, url, branch);
  },
};

export const initCommand: CommandDef = {
  name: 'init',
  tier: 'system',
  options: { 'project-id': { type: 'string' }, draft: { type: 'string' } },
  run: async (a) => {
    const id = projectId(a);
    const draft = a.draft;
    if (typeof draft !== 'string' || !draft) fail('INVALID_ARGUMENT', t('core.argRequired', { name: 'draft' }));
    return initProject(id, draft);
  },
};

export const readinessCommand: CommandDef = {
  name: 'readiness',
  tier: 'readonly',
  options: { 'project-id': { type: 'string' }, mode: { type: 'string' } },
  run: async (a) => {
    const id = projectId(a);
    const mode = typeof a.mode === 'string' && a.mode ? a.mode : 'test';
    if (!(MODES as readonly string[]).includes(mode)) fail('INVALID_ARGUMENT', t('project.modeOneOf', { modes: MODES.join(', ') }));
    return readinessResult(id, mode as Mode);
  },
};

export const projectCommands: CommandDef[] = [discoverCommand, initCommand, readinessCommand];
