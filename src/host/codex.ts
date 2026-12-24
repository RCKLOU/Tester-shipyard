import fs from 'node:fs';
import path from 'node:path';
import { fail } from '../core/result.js';
import { t } from '../i18n/index.js';
import { applyPlan, findConflicts, packageRoot, ROLES } from './claude.js';
import type { HostAdapter, HostCheck, InstallPlan } from './types.js';

export const codexDir = (home: string): string => path.join(home, '.codex');
export const codexSkillTarget = (home: string): string => path.join(home, '.agents', 'skills', 'shipyard-oss');

function buildPlan(home: string): InstallPlan {
  const root = packageRoot();
  const from = path.join(root, 'skill');
  if (!fs.existsSync(path.join(from, 'SKILL.md'))) fail('INSTALL_SOURCE_MISSING', t('project.skillSourceMissing'));
  for (const role of Object.keys(ROLES)) {
    if (!fs.existsSync(path.join(root, 'roles', `${role}.md`))) fail('INSTALL_SOURCE_MISSING', t('project.roleSourceMissing', { role }));
  }
  const to = codexSkillTarget(home);
  return { skill: { from, to, extra: [{ from: path.join(root, 'roles'), to: path.join(to, 'roles') }] }, agents: [] };
}

function checks(home: string): HostCheck[] {
  const installed = fs.existsSync(path.join(codexSkillTarget(home), 'SKILL.md'));
  return [
    installed
      ? { id: 'codex-install', status: 'PASS', detail: t('project.codexInstalled') }
      : { id: 'codex-install', status: 'WARN', detail: t('project.codexNotInstalled') },
    { id: 'codex-guardrail', status: 'WARN', detail: t('project.codexGuardrail') },
  ];
}

export const codexAdapter: HostAdapter = {
  id: 'codex',
  buildPlan,
  findConflicts,
  applyPlan,
  checks,
  detected: (home) => fs.existsSync(codexDir(home)) || fs.existsSync(path.join(codexSkillTarget(home), 'SKILL.md')),
  suggestions: () => ({
    agents_md: [t('project.codexAgentsMd1'), t('project.codexAgentsMd2'), t('project.codexAgentsMd3'), t('project.codexAgentsMd4')],
    codex_config: ['sandbox_mode = "workspace-write"', 'approval_policy = "on-request"'],
  }),
};
