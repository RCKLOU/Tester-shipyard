import { sha256File } from '../core/hash.js';
import { registerExecutor } from '../core/human.js';
import { fail } from '../core/result.js';
import { writeJsonAtomic } from '../core/store.js';
import { t } from '../i18n/index.js';
import { discoveryDir, loadProfile, profilePath, repoConfigSha } from './profile.js';

// Runs only after approve has checked the TTY, the typed fingerprint and the binding.
registerExecutor('approve-profile', async (_decision, args, approvedBy) => {
  const id = String(args['project-id'] ?? '');
  const profile = loadProfile(id);
  if (!profile) fail('PROFILE_NOT_FOUND', t('project.profileNotFoundId', { id }));
  writeJsonAtomic(profilePath(id), {
    ...profile,
    status: 'APPROVED',
    approved_by: approvedBy,
    approved_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    repo_config_sha256: repoConfigSha(discoveryDir(id)),
  });
  return { project_id: id, sha256: sha256File(profilePath(id)) };
});
