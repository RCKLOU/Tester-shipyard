import { fail } from '../core/result.js';
import { t } from '../i18n/index.js';
import { claudeAdapter } from './claude.js';
import { codexAdapter } from './codex.js';
import type { HostAdapter } from './types.js';

export const HOSTS: HostAdapter[] = [claudeAdapter, codexAdapter];

export function hostFor(id: string): HostAdapter {
  const h = HOSTS.find((x) => x.id === id);
  if (!h) fail('INVALID_ARGUMENT', t('project.installUsage'));
  return h;
}
