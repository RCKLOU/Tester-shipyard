import { protectText } from '../core/redact.js';
import { fail, type CommandDef } from '../core/result.js';
import { t } from '../i18n/index.js';
import { defaultHome } from '../host/claude.js';
import { hostFor } from '../host/index.js';

export const installCommand: CommandDef = {
  name: 'install',
  tier: 'system',
  options: {
    host: { type: 'string' },
    'dry-run': { type: 'boolean' },
    'target-home': { type: 'string' },
  },
  run: async (a) => {
    if (typeof a.host !== 'string') fail('INVALID_ARGUMENT', t('project.installUsage'));
    const host = hostFor(a.host);
    const th = a['target-home'];
    if (th !== undefined && (typeof th !== 'string' || th === '')) fail('INVALID_ARGUMENT', t('project.argNeedsValue', { name: 'target-home' }));
    const home = typeof th === 'string' ? th : defaultHome();
    const plan = host.buildPlan(home);
    const conflicts = host.findConflicts(plan);
    if (conflicts.length > 0) {
      return {
        command: 'install',
        status: 'BLOCKED',
        reasons: ['INSTALL_CONFLICT'],
        conflicts: conflicts.map(protectText),
        needs: [t('project.installConflictNeeds')],
      };
    }
    const dryRun = a['dry-run'] === true;
    if (!dryRun) host.applyPlan(plan);
    return {
      command: 'install',
      status: 'PASS',
      host: host.id,
      dry_run: dryRun,
      skill: protectText(plan.skill.to),
      agents: plan.agents.map((x) => protectText(x.to)),
      ...host.suggestions(),
    };
  },
};
