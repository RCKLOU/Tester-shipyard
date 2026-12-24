import fs from 'node:fs';
import path from 'node:path';
import { registerExecutor } from '../core/human.js';
import { protectText } from '../core/redact.js';
import { fail } from '../core/result.js';
import { deploymentsDir, writeJsonAtomic } from '../core/store.js';
import { t } from '../i18n/index.js';
import { loadProfile } from './profile.js';

const now = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

// Runs only after approve has checked the TTY, the typed fingerprint and the binding (target-id|sha).
registerExecutor('baseline', async (_decision, args, approvedBy) => {
  const project = String(args['project-id'] ?? '');
  const target = String(args['target-id'] ?? '');
  const sha = String(args.sha ?? '');
  if (!project) fail('INVALID_ARGUMENT', t('core.argRequired', { name: 'project-id' }));
  if (!/^[0-9a-f]{40}$/.test(sha)) fail('INVALID_ARGUMENT', t('core.shaFull'));
  if (!loadProfile(project)) fail('PROFILE_NOT_FOUND', t('project.profileNotFoundId', { id: project }));
  const dir = path.join(deploymentsDir(), project, target);
  const currentFile = path.join(dir, 'current.json');
  if (fs.existsSync(currentFile)) return { blocked: 'BASELINE_EXISTS' };
  const note = typeof args.note === 'string' ? protectText(args.note) : '';
  const record = {
    project_id: project,
    target_id: target,
    sha,
    package_sha256: null,
    source: 'manual-initial',
    recorded_by: approvedBy,
    verified_at: now(),
    ...(note ? { note } : {}),
  };
  writeJsonAtomic(currentFile, record);
  fs.appendFileSync(path.join(dir, 'history.jsonl'), JSON.stringify(record) + '\n', 'utf8');
  return { target_id: target, sha };
});
