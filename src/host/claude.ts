import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fail } from '../core/result.js';
import { shipyardHome } from '../core/store.js';
import { t } from '../i18n/index.js';
import type { HostAdapter, HostCheck, InstallPlan } from './types.js';

export const MARKER = '<!-- shipyard-oss -->';

export type { HostCheck, InstallPlan } from './types.js';

/** Agent file name suffix and the one-line description Claude Code shows for each role. */
export const ROLES: Record<string, string> = {
  'change-analyst':
    'Shipyard change analysis (after acquire and analyze). Reads the run scope files and explains risks, test needs and PR field problems in plain words. Read-only.',
  'delivery-engineer':
    'Shipyard delivery preparation (before packaging and after the delivery folder exists). Lists missing delivery items and writes the build command for a person to run. Read-only.',
  'assurance-reviewer':
    'Shipyard independent review of the delivery folder and the test and deployment evidence. Returns a Review Verdict JSON. Read-only; never overrules a failed gate.',
};

/**
 * Lines a person may add to ~/.claude/settings.json. install prints them and never writes them.
 * Read is never denied: the agent and the roles read run files. Only the human-decision state is guarded.
 */
export function suggestedDeny(): string[] {
  const root = shipyardHome().replace(/\\/g, '/');
  return [
    'Bash(git push:*)',
    'Bash(shipyard-oss approve:*)',
    `Edit(${root}/requests/**)`,
    `Write(${root}/requests/**)`,
    `Edit(${root}/runs/*/*/approvals/**)`,
    `Write(${root}/runs/*/*/approvals/**)`,
  ];
}

export const packageRoot = (): string => path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const claudeDir = (home: string): string => path.join(home, '.claude');
export const skillTarget = (home: string): string => path.join(claudeDir(home), 'skills', 'shipyard-oss');
export const agentTarget = (home: string, role: string): string =>
  path.join(claudeDir(home), 'agents', `shipyard-oss-${role}.md`);

export function renderAgent(role: string, body: string): string {
  const head = ['---', `name: shipyard-oss-${role}`, `description: ${ROLES[role]}`, 'tools: Read, Grep, Glob', '---', '', MARKER, ''];
  return head.join('\n') + body.replace(/\r\n/g, '\n').trimStart();
}

export function buildPlan(home: string): InstallPlan {
  const root = packageRoot();
  const agents = Object.keys(ROLES).map((role) => {
    const src = path.join(root, 'roles', `${role}.md`);
    if (!fs.existsSync(src)) fail('INSTALL_SOURCE_MISSING', t('project.roleSourceMissing', { role }));
    return { role, to: agentTarget(home, role), content: renderAgent(role, fs.readFileSync(src, 'utf8')) };
  });
  const from = path.join(root, 'skill');
  if (!fs.existsSync(path.join(from, 'SKILL.md'))) fail('INSTALL_SOURCE_MISSING', t('project.skillSourceMissing'));
  return { skill: { from, to: skillTarget(home) }, agents };
}

/** Targets that exist but are not ours. Never overwritten. */
export function findConflicts(plan: InstallPlan): string[] {
  const out: string[] = [];
  const skillMd = path.join(plan.skill.to, 'SKILL.md');
  if (fs.existsSync(plan.skill.to) && !(fs.existsSync(skillMd) && fs.readFileSync(skillMd, 'utf8').includes(MARKER))) {
    out.push(plan.skill.to);
  }
  for (const a of plan.agents) {
    if (fs.existsSync(a.to) && !fs.readFileSync(a.to, 'utf8').includes(MARKER)) out.push(a.to);
  }
  return out;
}

export function applyPlan(plan: InstallPlan): void {
  fs.rmSync(plan.skill.to, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(plan.skill.to), { recursive: true });
  fs.cpSync(plan.skill.from, plan.skill.to, { recursive: true });
  for (const x of plan.skill.extra ?? []) fs.cpSync(x.from, x.to, { recursive: true });
  for (const a of plan.agents) {
    fs.mkdirSync(path.dirname(a.to), { recursive: true });
    fs.writeFileSync(a.to, a.content);
  }
}

function readSettings(home: string): { exists: boolean; json?: any; bad?: boolean } {
  const f = path.join(claudeDir(home), 'settings.json');
  if (!fs.existsSync(f)) return { exists: false };
  try {
    return { exists: true, json: JSON.parse(fs.readFileSync(f, 'utf8')) };
  } catch {
    return { exists: true, bad: true };
  }
}

/** Read-only checks of the Claude Code setup. WARN means "please look"; none of them blocks. */
export function hostChecks(host: 'claude', home: string): HostCheck[] {
  if (host !== 'claude') return [];
  const checks: HostCheck[] = [];
  const installed =
    fs.existsSync(path.join(skillTarget(home), 'SKILL.md')) && Object.keys(ROLES).every((r) => fs.existsSync(agentTarget(home, r)));
  checks.push(
    installed
      ? { id: 'claude-install', status: 'PASS', detail: t('project.hostInstalled') }
      : { id: 'claude-install', status: 'WARN', detail: t('project.hostNotInstalled') },
  );
  const s = readSettings(home);
  if (!s.exists || s.bad || typeof s.json !== 'object' || s.json === null) {
    checks.push({
      id: 'claude-permissions-deny',
      status: 'WARN',
      detail: s.bad ? t('project.hostSettingsBad') : t('project.hostSettingsMissing'),
    });
    return checks;
  }
  const perms = s.json.permissions ?? {};
  const deny = Array.isArray(perms.deny) ? perms.deny : [];
  checks.push(
    deny.length > 0
      ? { id: 'claude-permissions-deny', status: 'PASS', detail: t('project.hostDenyCount', { count: deny.length }) }
      : { id: 'claude-permissions-deny', status: 'WARN', detail: t('project.hostDenyNone') },
  );
  const bypass = perms.defaultMode === 'bypassPermissions' || s.json.skipDangerousModePermissionPrompt === true;
  if (bypass) checks.push({ id: 'claude-bypass-mode', status: 'WARN', detail: t('project.hostBypass') });
  return checks;
}

export const defaultHome = (): string => os.homedir();

export const claudeAdapter: HostAdapter = {
  id: 'claude',
  buildPlan,
  findConflicts,
  applyPlan,
  checks: (home) => hostChecks('claude', home),
  detected: () => true,
  suggestions: () => ({ settings_json: t('project.settingsNotTouched'), suggested_permissions_deny: suggestedDeny() }),
};
